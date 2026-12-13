//! Native reference-image generation; no arbitrary HTTP access for renderer.
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageFormat, ImageReader, Limits};
use reqwest::{
    header::{HeaderName, HeaderValue, AUTHORIZATION},
    multipart::{Form, Part},
    Client, RequestBuilder,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fmt, io::Cursor, time::Duration};
use url::{Host, Url};

const MAX_REFERENCES: usize = 3;
const MAX_INPUT_BYTES: usize = 12 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 12 * 1024 * 1024;
const MAX_BODY_BYTES: usize = 20 * 1024 * 1024;
const MAX_CATALOG_BYTES: usize = 1024 * 1024;
const MAX_CATALOG_ROWS: usize = 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Protocol {
    MagpieImageEditsJson,
    OpenAiImagesEdit,
    GeminiGenerateContent,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TransportPolicy {
    HttpsOrLoopback,
    /// Unauthenticated plain HTTP, on an explicitly trusted private IP only.
    AllowUnauthenticatedPrivateHttp,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImageMedia {
    Png,
    Jpeg,
    Webp,
}

impl ImageMedia {
    pub fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
        }
    }

    fn from_mime(s: &str) -> Option<Self> {
        match s {
            "image/png" => Some(Self::Png),
            "image/jpeg" => Some(Self::Jpeg),
            "image/webp" => Some(Self::Webp),
            _ => None,
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Webp => "webp",
        }
    }
}

pub struct ReferenceImage<'a> {
    pub media: ImageMedia,
    pub bytes: &'a [u8],
}

pub struct GenerateRequest<'a> {
    pub prompt: &'a str,
    pub references: &'a [ReferenceImage<'a>],
}

pub struct GeneratedImage {
    pub media: ImageMedia,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum GatewayError {
    InvalidConfiguration,
    InsecureTransport,
    InvalidCredential,
    InvalidRequest,
    InvalidReference,
    Timeout,
    Unreachable,
    RedirectRefused,
    Authentication(u16),
    RateLimited,
    RequestRejected(u16),
    EndpointUnsupported(u16),
    RemoteFailure(u16),
    OtherHttp(u16),
    ResponseTooLarge,
    InvalidResponse,
    MissingInlineImage,
    InvalidImage,
}

impl fmt::Display for GatewayError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never render URLs, raw provider errors, prompts, images or credentials.
        write!(out, "image gateway: {self:?}")
    }
}
impl std::error::Error for GatewayError {}

/// Keep this in the native service, constructed only from a user-configured
/// provider profile. Intentionally not Debug or Serialize.
pub struct Gateway {
    client: Client,
    endpoint: Url,
    protocol: Protocol,
    model: String,
    credential: Option<HeaderValue>,
}

impl Gateway {
    /// api_root includes the version prefix (such as localhost:8080/v1,
    /// with scheme, or an HTTPS gateway prefix ending in /v1beta).
    pub fn new(
        api_root: &str,
        protocol: Protocol,
        model: &str,
        credential: Option<&str>,
        policy: TransportPolicy,
    ) -> Result<Self, GatewayError> {
        let endpoint = endpoint(api_root, protocol, model, credential.is_some(), policy)?;
        let credential = build_credential(protocol, credential)?;
        // Magpie's Flow adapter allows ten minutes for one image; leave
        // time to transfer the final reply rather than timing out early.
        let client = build_client(Duration::from_secs(match protocol {
            Protocol::MagpieImageEditsJson => 620,
            _ => 120,
        }))?;
        Ok(Self { client, endpoint, protocol, model: model.to_owned(), credential })
    }

    pub async fn generate_reference_image(
        &self, request: GenerateRequest<'_>,
    ) -> Result<GeneratedImage, GatewayError> {
        let prompt = request.prompt.trim();
        let refs = request.references;
        let size = refs.iter().try_fold(0usize, |n, r| n.checked_add(r.bytes.len()));
        if prompt.is_empty() || prompt.len() > 16 * 1024 || refs.is_empty()
            || refs.len() > MAX_REFERENCES || !matches!(size, Some(n) if n <= MAX_INPUT_BYTES)
        {
            return Err(GatewayError::InvalidRequest);
        }
        for r in refs {
            if checked_media(r.bytes) != Some(r.media) {
                return Err(GatewayError::InvalidReference);
            }
        }
        let builder = self.client.post(self.endpoint.clone());
        let builder = match self.protocol {
            Protocol::MagpieImageEditsJson => magpie_request(builder, &self.model, prompt, refs),
            Protocol::OpenAiImagesEdit => openai_request(builder, &self.model, prompt, refs)?,
            Protocol::GeminiGenerateContent => gemini_request(builder, prompt, refs),
        };
        let builder = with_credential(builder, self.protocol, self.credential.as_ref());
        let value = response_json(builder, MAX_BODY_BYTES).await?;
        parse_image(self.protocol, &value)
    }
}

fn valid_model(model: &str, protocol: Protocol) -> bool {
    !model.is_empty() && model.len() <= 128 && model.bytes().all(|b| {
        b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
            || (protocol != Protocol::GeminiGenerateContent && b == b'/')
    })
}

fn endpoint(
    api_root: &str, protocol: Protocol, model: &str, has_credential: bool, policy: TransportPolicy,
) -> Result<Url, GatewayError> {
    if !valid_model(model, protocol) {
        return Err(GatewayError::InvalidConfiguration);
    }
    let mut url = versioned_root(api_root, protocol, has_credential, policy)?;
    let mut segments = url.path_segments_mut().map_err(|_| GatewayError::InvalidConfiguration)?;
    segments.pop_if_empty();
    match protocol {
        Protocol::MagpieImageEditsJson | Protocol::OpenAiImagesEdit => {
            segments.push("images").push("edits");
        }
        Protocol::GeminiGenerateContent => {
            segments.push("models").push(&format!("{model}:generateContent"));
        }
    }
    drop(segments);
    Ok(url)
}

// A bare Magpie host denotes its documented v1 root. Keep an explicit
// reverse-proxy/version prefix intact for both discovery and generation.
fn versioned_root(api_root: &str, protocol: Protocol, has_credential: bool, policy: TransportPolicy) -> Result<Url, GatewayError> {
    let url = Url::parse(api_root).map_err(|_| GatewayError::InvalidConfiguration)?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none()
        || !url.username().is_empty() || url.password().is_some() || url.query().is_some()
        || url.fragment().is_some() || !url.path().bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~')
        })
    {
        return Err(GatewayError::InvalidConfiguration);
    }
    if url.scheme() == "http" {
        let (loopback, private_ip) = match url.host().ok_or(GatewayError::InvalidConfiguration)? {
            Host::Ipv4(ip) => (ip.is_loopback(), ip.is_private()),
            Host::Ipv6(ip) => (ip.is_loopback(), (ip.segments()[0] & 0xfe00) == 0xfc00),
            Host::Domain("localhost") => (true, false),
            Host::Domain(_) => (false, false),
        };
        if !loopback && !(policy == TransportPolicy::AllowUnauthenticatedPrivateHttp
            && private_ip && !has_credential)
        {
            return Err(GatewayError::InsecureTransport);
        }
    }
    let mut url = url;
    if protocol == Protocol::MagpieImageEditsJson && url.path() == "/" {
        url.set_path("/v1");
    }
    Ok(url)
}

fn build_credential(protocol: Protocol, credential: Option<&str>) -> Result<Option<HeaderValue>, GatewayError> {
    credential.map(|value| {
        if value.is_empty() || value.len() > 4096 || value.bytes().any(|b| !b.is_ascii_graphic()) {
            return Err(GatewayError::InvalidCredential);
        }
        let value = match protocol {
            Protocol::MagpieImageEditsJson | Protocol::OpenAiImagesEdit => format!("Bearer {value}"),
            Protocol::GeminiGenerateContent => value.to_owned(),
        };
        let mut value = HeaderValue::from_str(&value).map_err(|_| GatewayError::InvalidCredential)?;
        value.set_sensitive(true);
        Ok(value)
    }).transpose()
}

fn build_client(timeout: Duration) -> Result<Client, GatewayError> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .no_proxy()
        .referer(false)
        .connect_timeout(Duration::from_secs(8))
        .timeout(timeout)
        .build().map_err(|_| GatewayError::InvalidConfiguration)
}

fn with_credential(builder: RequestBuilder, protocol: Protocol, credential: Option<&HeaderValue>) -> RequestBuilder {
    match credential {
        Some(credential) => builder.header(match protocol {
            Protocol::MagpieImageEditsJson | Protocol::OpenAiImagesEdit => AUTHORIZATION,
            Protocol::GeminiGenerateContent => HeaderName::from_static("x-goog-api-key"),
        }, credential.clone()),
        None => builder,
    }
}

async fn response_json(builder: RequestBuilder, max_bytes: usize) -> Result<Value, GatewayError> {
    let mut response = builder.send().await.map_err(transport_error)?;
    check_status(response.status().as_u16())?;
    if response.content_length().is_some_and(|n| n > max_bytes as u64) {
        return Err(GatewayError::ResponseTooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        if chunk.len() > max_bytes - bytes.len() {
            return Err(GatewayError::ResponseTooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| GatewayError::InvalidResponse)
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ImageModel {
    pub id: String,
    pub label: String,
    pub provider: Option<String>,
    pub is_group: bool,
    /// The catalog advertises image-edit, not a live-generation success.
    pub verified: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ImageCatalog {
    pub models: Vec<ImageModel>,
    pub incomplete: bool,
}

/// Read only what the selected Magpie gateway exposes to this credential.
/// The documented unfiltered endpoint lists chat models, not drawers.
pub async fn list_magpie_image_models(
    api_root: &str, credential: Option<&str>, policy: TransportPolicy,
) -> Result<ImageCatalog, GatewayError> {
    let protocol = Protocol::MagpieImageEditsJson;
    let mut endpoint = versioned_root(api_root, protocol, credential.is_some(), policy)?;
    endpoint.path_segments_mut().map_err(|_| GatewayError::InvalidConfiguration)?.pop_if_empty().push("models");
    endpoint.query_pairs_mut().append_pair("kind", "image");
    let credential = build_credential(protocol, credential)?;
    let client = build_client(Duration::from_secs(12))?;
    let request = with_credential(client.get(endpoint).header("Accept", "application/json"), protocol, credential.as_ref());
    parse_image_catalog(&response_json(request, MAX_CATALOG_BYTES).await?)
}

fn clean_label(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    // Reject control characters and bidi overrides supplied by the gateway.
    if text.is_empty() || text.chars().count() > 128 || text.chars().any(|c| {
        c.is_control() || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    }) {
        return None;
    }
    Some(text.to_owned())
}

fn parse_image_catalog(value: &Value) -> Result<ImageCatalog, GatewayError> {
    let rows = value.get("data").and_then(Value::as_array).ok_or(GatewayError::InvalidResponse)?;
    let mut incomplete = rows.len() > MAX_CATALOG_ROWS;
    let mut models = BTreeMap::<String, ImageModel>::new();
    for row in rows.iter().take(MAX_CATALOG_ROWS) {
        let Some(id) = row.get("id").and_then(Value::as_str).filter(|x| valid_model(x, Protocol::MagpieImageEditsJson)) else {
            incomplete = true;
            continue;
        };
        if row.get("kind").is_some_and(|x| x.as_str() != Some("image")) {
            continue;
        }
        let verified = match row.get("supported_endpoint_types") {
            Some(endpoints) => {
                // Older catalogs omit edit metadata. An explicit list lacking
                // edit support is different: do not offer such an entry.
                let Some(endpoints) = endpoints.as_array() else { incomplete = true; continue; };
                if !endpoints.iter().any(|x| x.as_str() == Some("image-edit")) {
                    continue;
                }
                true
            }
            None => {
                // An older image row may be usable, but image input on its own
                // is not image generation, and text-only drawers can't edit.
                if row.pointer("/modalities/input").and_then(Value::as_array)
                    .is_some_and(|xs| !xs.iter().any(|x| x.as_str() == Some("image")))
                    || row.pointer("/modalities/output").and_then(Value::as_array)
                    .is_some_and(|xs| !xs.iter().any(|x| x.as_str() == Some("image")))
                {
                    continue;
                }
                false
            }
        };
        let entry = ImageModel {
            id: id.into(),
            label: clean_label(row.get("display_name")).unwrap_or_else(|| id.into()),
            provider: clean_label(row.get("owned_by")),
            // Magpie documents group/<id> and auto/<id> for routing groups.
            // A slash alone also appears in ordinary provider/model IDs.
            is_group: id.starts_with("group/") || id.starts_with("auto/")
                || row.get("group").and_then(Value::as_bool) == Some(true)
                || row.get("is_group").and_then(Value::as_bool) == Some(true),
            verified,
        };
        // If a server duplicates bare and typed metadata for one ID, retain
        // the eligible typed record rather than a stale alias.
        models.entry(id.into()).and_modify(|previous| {
            if !previous.verified && entry.verified {
                *previous = entry.clone();
            }
        }).or_insert(entry);
    }
    Ok(ImageCatalog { models: models.into_values().collect(), incomplete })
}

fn openai_request(
    builder: RequestBuilder, model: &str, prompt: &str, refs: &[ReferenceImage<'_>],
) -> Result<RequestBuilder, GatewayError> {
    let mut form = Form::new().text("model", model.to_owned()).text("prompt", prompt.to_owned());
    for (i, reference) in refs.iter().enumerate() {
        let part = Part::bytes(reference.bytes.to_vec())
            .file_name(format!("reference-{i}.{}", reference.media.extension()))
            .mime_str(reference.media.mime()).map_err(|_| GatewayError::InvalidRequest)?;
        form = form.part("image[]", part);
    }
    Ok(builder.multipart(form))
}

fn magpie_request(
    builder: RequestBuilder, model: &str, prompt: &str, refs: &[ReferenceImage<'_>],
) -> RequestBuilder {
    let images: Vec<String> = refs.iter().map(|reference| {
        format!("data:{};base64,{}", reference.media.mime(), STANDARD.encode(reference.bytes))
    }).collect();
    builder.json(&json!({
        "model": model,
        "prompt": prompt,
        "n": 1,
        "response_format": "b64_json",
        "image": images
    }))
}

fn gemini_request(builder: RequestBuilder, prompt: &str, refs: &[ReferenceImage<'_>]) -> RequestBuilder {
    let mut parts = vec![json!({"text": prompt})];
    parts.extend(refs.iter().map(|reference| json!({"inlineData": {
        "mimeType": reference.media.mime(),
        "data": STANDARD.encode(reference.bytes)
    }})));
    builder.json(&json!({
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {"responseModalities": ["TEXT", "IMAGE"]}
    }))
}

fn parse_image(protocol: Protocol, value: &Value) -> Result<GeneratedImage, GatewayError> {
    let (encoded, mut expected) = match protocol {
        Protocol::MagpieImageEditsJson | Protocol::OpenAiImagesEdit => (
            value.pointer("/data/0/b64_json").and_then(Value::as_str)
                .ok_or(GatewayError::MissingInlineImage)?,
            None,
        ),
        Protocol::GeminiGenerateContent => {
            let parts = value.pointer("/candidates/0/content/parts")
                .and_then(Value::as_array).ok_or(GatewayError::MissingInlineImage)?;
            let blob = parts.iter().filter(|part| part["thought"].as_bool() != Some(true))
                .find_map(|part| part.get("inlineData")).ok_or(GatewayError::MissingInlineImage)?;
            let media = blob["mimeType"].as_str().and_then(ImageMedia::from_mime)
                .ok_or(GatewayError::InvalidImage)?;
            (blob["data"].as_str().ok_or(GatewayError::InvalidResponse)?, Some(media))
        }
    };
    let encoded = if protocol == Protocol::MagpieImageEditsJson {
        let trimmed = encoded.trim();
        if let Some(data) = trimmed.strip_prefix("data:") {
            let (prefix, payload) = data.split_once(',').ok_or(GatewayError::InvalidImage)?;
            let mime = prefix.strip_suffix(";base64").ok_or(GatewayError::InvalidImage)?;
            expected = Some(ImageMedia::from_mime(mime).ok_or(GatewayError::InvalidImage)?);
            payload
        } else {
            trimmed
        }
    } else {
        encoded
    };
    if encoded.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
        return Err(GatewayError::ResponseTooLarge);
    }
    let bytes = if protocol == Protocol::MagpieImageEditsJson
        && encoded.bytes().any(|b| b.is_ascii_whitespace())
    {
        let compact: Vec<u8> = encoded.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
        STANDARD.decode(compact)
    } else {
        STANDARD.decode(encoded)
    }.map_err(|_| GatewayError::InvalidImage)?;
    let media = checked_media(&bytes).ok_or(GatewayError::InvalidImage)?;
    if expected.is_some_and(|v| v != media) {
        return Err(GatewayError::InvalidImage);
    }
    Ok(GeneratedImage { media, bytes })
}

fn checked_media(bytes: &[u8]) -> Option<ImageMedia> {
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let media = match reader.format()? {
        ImageFormat::Jpeg => ImageMedia::Jpeg,
        ImageFormat::Png => ImageMedia::Png,
        ImageFormat::WebP => ImageMedia::Webp,
        _ => return None,
    };
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    reader.decode().ok()?;
    Some(media)
}

fn check_status(code: u16) -> Result<(), GatewayError> {
    match code {
        200..=299 => Ok(()),
        300..=399 => Err(GatewayError::RedirectRefused),
        401 | 403 => Err(GatewayError::Authentication(code)),
        404 | 405 | 501 => Err(GatewayError::EndpointUnsupported(code)),
        400 | 415 | 422 => Err(GatewayError::RequestRejected(code)),
        429 => Err(GatewayError::RateLimited),
        500..=599 => Err(GatewayError::RemoteFailure(code)),
        _ => Err(GatewayError::OtherHttp(code)),
    }
}

fn transport_error(error: reqwest::Error) -> GatewayError {
    if error.is_timeout() { GatewayError::Timeout } else { GatewayError::Unreachable }
}
