use base64::{engine::general_purpose::STANDARD, Engine};
use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use pet_gateway::{list_magpie_image_models, Gateway, GatewayError, GenerateRequest, ImageMedia, Protocol, ReferenceImage, TransportPolicy};
use serde_json::{json, Value};
use std::{io::Cursor, time::Duration};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpListener, task::JoinHandle, time::timeout};

const POLICY: TransportPolicy = TransportPolicy::HttpsOrLoopback;

fn png(palette: [u8; 4]) -> Vec<u8> {
    let image = DynamicImage::ImageRgba8(RgbaImage::from_pixel(2, 2, Rgba(palette)));
    let mut buffer = Cursor::new(Vec::new());
    image.write_to(&mut buffer, ImageFormat::Png).unwrap();
    buffer.into_inner()
}

async fn fixture(status: &str, headers: &str, body: String) -> (String, JoinHandle<(String, Vec<u8>)>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
        body.len()
    );
    let worker = tokio::spawn(async move {
        timeout(Duration::from_secs(3), async {
            let (mut socket, peer) = listener.accept().await.unwrap();
            assert!(peer.ip().is_loopback());
            let mut raw = Vec::new();
            let header_end = loop {
                let mut buf = [0; 4096];
                let n = socket.read(&mut buf).await.unwrap();
                assert!(n > 0 && raw.len() < 64 * 1024);
                raw.extend_from_slice(&buf[..n]);
                if let Some(i) = raw.windows(4).position(|w| w == b"\r\n\r\n") { break i + 4; }
            };
            let header = String::from_utf8(raw[..header_end].to_vec()).unwrap();
            let content_length: usize = header.lines().filter_map(|line| line.split_once(':'))
                .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                .map_or(0, |(_, value)| value.trim().parse().unwrap());
            assert!(content_length < 64 * 1024);
            while raw.len() - header_end < content_length {
                let mut buf = [0; 4096];
                let n = socket.read(&mut buf).await.unwrap();
                assert!(n > 0);
                raw.extend_from_slice(&buf[..n]);
            }
            socket.write_all(response.as_bytes()).await.unwrap();
            (header, raw[header_end..header_end + content_length].to_vec())
        }).await.expect("loopback fixture timed out")
    });
    (format!("http://{addr}"), worker)
}

fn refs<'a>(first: &'a [u8], second: &'a [u8]) -> [ReferenceImage<'a>; 2] {
    [ReferenceImage { media: ImageMedia::Png, bytes: first },
        ReferenceImage { media: ImageMedia::Png, bytes: second }]
}

#[tokio::test]
async fn openai_edit_follows_multipart_contract_under_custom_base() {
    let front = png([220, 100, 140, 255]);
    let views = png([110, 30, 65, 255]);
    let output = png([0, 0, 0, 0]);
    let (origin, worker) = fixture("200 OK", "", json!({
        "data": [{"b64_json": STANDARD.encode(&output)}]
    }).to_string()).await;
    let gateway = Gateway::new(&format!("{origin}/provider/v1/"), Protocol::OpenAiImagesEdit,
        "magpie/model-a", Some("synthetic-secret"), POLICY).unwrap();
    let result = gateway.generate_reference_image(GenerateRequest { prompt: "Synthesize pose",
        references: &refs(&views, &front) }).await.unwrap();
    let (headers, body) = worker.await.unwrap();
    assert!(headers.starts_with("POST /provider/v1/images/edits HTTP/1.1\r\n"));
    let headers_lower = headers.to_ascii_lowercase();
    assert!(headers_lower.contains("authorization: bearer synthetic-secret"));
    assert!(!headers_lower.contains("x-goog-api-key"));
    assert!(headers_lower.contains("content-type: multipart/form-data; boundary="));
    let rendered = String::from_utf8_lossy(&body);
    assert_eq!(rendered.matches("name=\"image[]\"").count(), 2);
    assert!(rendered.contains("magpie/model-a") && rendered.contains("Synthesize pose"));
    assert!(body.windows(views.len()).any(|w| w == views.as_slice()));
    assert!(body.windows(front.len()).any(|w| w == front.as_slice()));
    assert_eq!(result.media, ImageMedia::Png);
    assert_eq!(result.bytes, output);
}

#[tokio::test]
async fn magpie_edit_uses_outer_json_gateway_with_both_references() {
    let views = png([220, 100, 140, 255]);
    let front = png([110, 30, 65, 255]);
    let output = png([0, 0, 0, 0]);
    let encoded = STANDARD.encode(&output);
    // Magpie adapters may return a data URL in b64_json. It is decoded
    // locally rather than treated as a URL to be downloaded.
    let response_image = format!(" data:image/png;base64,{}\n{} ", &encoded[..20], &encoded[20..]);
    let (origin, worker) = fixture("200 OK", "", json!({
        "data": [{"b64_json": response_image}]
    }).to_string()).await;
    let gateway = Gateway::new(&format!("{origin}/v1"), Protocol::MagpieImageEditsJson,
        "gflow/nano3", Some("synthetic-external-key"), POLICY).unwrap();
    let result = gateway.generate_reference_image(GenerateRequest { prompt: "Synthesize pose",
        references: &refs(&views, &front) }).await.unwrap();
    let (headers, body) = worker.await.unwrap();
    assert!(headers.starts_with("POST /v1/images/edits HTTP/1.1\r\n"));
    let headers_lower = headers.to_ascii_lowercase();
    assert!(headers_lower.contains("authorization: bearer synthetic-external-key"));
    assert!(headers_lower.contains("content-type: application/json"));
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body, json!({
        "model": "gflow/nano3",
        "prompt": "Synthesize pose",
        "n": 1,
        "response_format": "b64_json",
        "image": [
            format!("data:image/png;base64,{}", STANDARD.encode(&views)),
            format!("data:image/png;base64,{}", STANDARD.encode(&front))
        ]
    }));
    assert_eq!(result.media, ImageMedia::Png);
    assert_eq!(result.bytes, output);
}

#[tokio::test]
async fn magpie_does_not_fetch_url_only_output() {
    let front = png([240, 240, 100, 255]);
    let (origin, worker) = fixture("200 OK", "", json!({
        "data": [{"url":"http://127.0.0.1:1/not-downloaded"}]
    }).to_string()).await;
    let gateway = Gateway::new(&format!("{origin}/v1"), Protocol::MagpieImageEditsJson,
        "gflow/nano3", Some("synthetic"), POLICY).unwrap();
    let err = gateway.generate_reference_image(GenerateRequest { prompt: "pose",
        references: &refs(&front, &front) }).await.err().unwrap();
    assert_eq!(err, GatewayError::MissingInlineImage);
    worker.await.unwrap();
}

#[tokio::test]
async fn gemini_uses_inline_parts_skips_thought_and_keeps_header_private() {
    let front = png([240, 240, 100, 255]);
    let views = png([25, 50, 80, 255]);
    let output = png([0, 255, 0, 255]);
    let (origin, worker) = fixture("200 OK", "", json!({
        "candidates": [{"content": {"parts": [
            {"text":"made a pose"},
            {"thought":true,"inlineData":{"mimeType":"image/png","data":"not an image"}},
            {"inlineData":{"mimeType":"image/png","data":STANDARD.encode(&output)}}
        ]}}]
    }).to_string()).await;
    let gateway = Gateway::new(&format!("{origin}/gemini/v1beta"), Protocol::GeminiGenerateContent,
        "fixture-image", Some("synthetic-key"), POLICY).unwrap();
    let result = gateway.generate_reference_image(GenerateRequest { prompt: "Draw pose",
        references: &refs(&views, &front) }).await.unwrap();
    let (headers, body) = worker.await.unwrap();
    assert!(headers.starts_with("POST /gemini/v1beta/models/fixture-image:generateContent HTTP/1.1\r\n"), "{headers}");
    let headers_lower = headers.to_ascii_lowercase();
    assert!(headers_lower.contains("x-goog-api-key: synthetic-key"));
    assert!(!headers_lower.contains("authorization:"));
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["generationConfig"]["responseModalities"], json!(["TEXT", "IMAGE"]));
    let parts = &body["contents"][0]["parts"];
    assert_eq!(parts[0]["text"], "Draw pose");
    assert_eq!(parts[1]["inlineData"]["data"], STANDARD.encode(&views));
    assert_eq!(parts[2]["inlineData"]["data"], STANDARD.encode(&front));
    assert_eq!(result.bytes, output);
}

#[tokio::test]
async fn redirect_and_url_only_output_never_trigger_download() {
    let front = png([240, 240, 240, 255]);
    for (status, headers, body, expected) in [
        ("307 Temporary Redirect", "Location: http://127.0.0.1:1/not-followed\r\n", "{}",
            GatewayError::RedirectRefused),
        ("200 OK", "", r#"{"data":[{"url":"http://127.0.0.1:1/not-downloaded"}]}"#,
            GatewayError::MissingInlineImage),
        ("429 Too Many Requests", "", r#"{"error":{"message":"do not display this"}} "#,
            GatewayError::RateLimited),
        ("200 OK", "", r#"{"data":[{"b64_json":"aW52YWxpZA=="}]}"#, GatewayError::InvalidImage),
    ] {
        let (origin, worker) = fixture(status, headers, body.to_owned()).await;
        let gateway = Gateway::new(&format!("{origin}/v1"), Protocol::OpenAiImagesEdit,
            "fixture-image", Some("synthetic"), POLICY).unwrap();
        let err = gateway.generate_reference_image(GenerateRequest { prompt: "pose",
            references: &refs(&front, &front) }).await.err().unwrap();
        assert_eq!(err, expected);
        worker.await.unwrap();
    }
}

#[test]
fn rejects_plain_http_beyond_trusted_scope_and_invalid_paths() {
    for root in ["http://8.8.8.8/v1", "http://192.168.0.12/v1", "http://nas.local/v1",
        "http://169.254.169.254/v1"] {
        assert_eq!(Gateway::new(root, Protocol::OpenAiImagesEdit, "fixture", None, POLICY).err(),
            Some(GatewayError::InsecureTransport));
    }
    let opt_in = TransportPolicy::AllowUnauthenticatedPrivateHttp;
    assert!(Gateway::new("http://192.168.0.12/v1", Protocol::OpenAiImagesEdit, "fixture", None,
        opt_in).is_ok());
    assert_eq!(Gateway::new("http://192.168.0.12/v1", Protocol::OpenAiImagesEdit, "fixture",
        Some("synthetic"), opt_in).err(), Some(GatewayError::InsecureTransport));
    for root in ["file:///tmp", "https://u:pass@example.com/v1", "https://example.com/v1?key=x",
        "https://example.com/v1#foo", "https://example.com/%2f"] {
        assert_eq!(Gateway::new(root, Protocol::OpenAiImagesEdit, "fixture", None, POLICY).err(),
            Some(GatewayError::InvalidConfiguration));
    }
    assert_eq!(Gateway::new("https://example.com/v1beta", Protocol::GeminiGenerateContent,
        "../different-action", None, POLICY).err(), Some(GatewayError::InvalidConfiguration));
}


#[tokio::test]
async fn magpie_catalog_reads_only_image_edit_metadata_with_explicit_groups() {
    let (origin, worker) = fixture("200 OK", "", json!({"data":[
        {"id":"gflow/nano3","kind":"image","display_name":"Nano Banana 3","owned_by":"gflow",
            "supported_endpoint_types":["image-generation","image-edit"]},
        {"id":"group/best","display_name":"Pictures","kind":"image",
            "supported_endpoint_types":["image-edit"]},
        {"id":"route/legacy","display_name":"Legacy"},
        {"id":"gflow/nano3","display_name":"Unverified duplicate"},
        {"id":"draw/text-only","kind":"image","supported_endpoint_types":["image-generation"]},
        {"id":"example/vision-chat","kind":"chat","modalities":{"input":["text","image"],"output":["text"]}},
        {"id":"example/old-vision-chat","modalities":{"input":["text","image"],"output":["text"]}},
        {"id":"movie/video","kind":"video","supported_endpoint_types":["video"]},
        {"id":"broken?token=something","kind":"image","supported_endpoint_types":["image-edit"]},
        {"id":"safe/example","display_name":"bad\u{202e}label","kind":"image"}
    ]}).to_string()).await;
    let catalog = list_magpie_image_models(&format!("{origin}/provider/v1/"), Some("fixture-key"), POLICY).await.unwrap();
    let (header, bytes) = worker.await.unwrap();
    assert!(header.starts_with("GET /provider/v1/models?kind=image HTTP/1.1\r\n"));
    assert!(header.to_ascii_lowercase().contains("authorization: bearer fixture-key"));
    assert!(bytes.is_empty());
    assert!(catalog.incomplete);
    let ids: Vec<_> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, vec!["gflow/nano3", "group/best", "route/legacy", "safe/example"]);
    assert_eq!(catalog.models[0].label,"Nano Banana 3");
    assert_eq!(catalog.models[0].provider.as_deref(),Some("gflow"));
    assert!(catalog.models[0].verified);
    assert!(!catalog.models[0].is_group);
    assert!(catalog.models[1].is_group);
    assert!(catalog.models[1].verified);
    assert!(!catalog.models[2].verified);
    assert!(!catalog.models[2].is_group); // Slash does not imply a group.
    assert_eq!(catalog.models[3].label,"safe/example");
}

#[tokio::test]
async fn magpie_catalog_uses_documented_v1_on_a_bare_host_and_distinguishes_empty() {
    let (origin, worker) = fixture("200 OK", "", r#"{"data":[]}"#.into()).await;
    let catalog = list_magpie_image_models(&origin, None, POLICY).await.unwrap();
    let (header, bytes) = worker.await.unwrap();
    assert!(header.starts_with("GET /v1/models?kind=image HTTP/1.1\r\n"));
    assert!(!header.to_ascii_lowercase().contains("authorization:"));
    assert!(bytes.is_empty() && catalog.models.is_empty() && !catalog.incomplete);
}

#[tokio::test]
async fn magpie_catalog_rejects_redirects_errors_and_invalid_bodies() {
    for (status, headers, body, expected) in [
        ("307 Temporary Redirect", "Location: http://127.0.0.1:1/never\r\n", "".into(), GatewayError::RedirectRefused),
        ("401 Unauthorized", "", "{}".into(), GatewayError::Authentication(401)),
        ("404 Not Found", "", "{}".into(), GatewayError::EndpointUnsupported(404)),
        ("429 Too Many Requests", "", "{}".into(), GatewayError::RateLimited),
        ("200 OK", "", r#"{"data":"invalid"}"#.into(), GatewayError::InvalidResponse),
        ("200 OK", "", "x".repeat(1024*1024+1), GatewayError::ResponseTooLarge),
    ] {
        let (origin, worker) = fixture(status, headers, body).await;
        assert_eq!(list_magpie_image_models(&origin, Some("fixture-key"), POLICY).await.err(), Some(expected));
        // For the advertised oversized value the client may close while the
        // server still writes bytes. Ignore its expected send-side reset.
        let _ = worker.await;
    }
    assert_eq!(list_magpie_image_models("http://192.168.10.20/v1", Some("fixture-key"),
        TransportPolicy::AllowUnauthenticatedPrivateHttp).await.err(), Some(GatewayError::InsecureTransport));
    assert_eq!(list_magpie_image_models("http://127.0.0.1:1/v1?redirect=off", None, POLICY).await.err(),
        Some(GatewayError::InvalidConfiguration));
}
