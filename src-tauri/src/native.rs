use base64::{engine::general_purpose::STANDARD, Engine};
use image::{imageops, DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, RgbaImage};
use pet_gateway::{GenerateRequest, Gateway, GatewayError, ImageMedia, ReferenceImage, TransportPolicy};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use crate::package_store::{OwnedAssetPack, Store};

const MAX_REFERENCE: usize = 8 * 1024 * 1024;
const MAX_INPUT_SIDE: u32 = 4096;
const MAX_INPUT_PIXELS: u64 = 16_000_000;
const FRAME_SIDE: u32 = 512;
const REQUEST_CAP: u32 = 24;
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInput {
    protocol: Protocol,
    api_root: String,
    model: String,
    credential: Option<String>,
    allow_private_http: bool,
}
#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Protocol { Magpie, Openai, Gemini }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireImage { mime_type: String, data: String }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferencePair { three_view: WireImage, front: WireImage }

#[derive(Deserialize, Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
#[serde(rename_all = "lowercase")]
pub enum Action { Idle, Walk, Petted, Lifted }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate { id: String, frames: Vec<String>, quality_issue: Option<&'static str> }

enum Preview {
    Usable(Vec<Vec<u8>>),
    Unusable { png: Vec<u8>, reason: &'static str },
}
impl Preview {
    fn into_candidate(self, ticket: String) -> Candidate {
        match self {
            Self::Usable(frames) => Candidate { id: ticket, frames: frames.iter().map(|f| STANDARD.encode(f)).collect(), quality_issue: None },
            Self::Unusable { png, reason } => Candidate { id: ticket, frames: vec![STANDARD.encode(png)], quality_issue: Some(reason) },
        }
    }
}

#[derive(Default)]
pub struct Native(Mutex<Session>);
#[derive(Default)]
struct Session {
    profile: Option<Arc<Gateway>>,
    active: Option<Active>,
    pending: Option<Master>,
    accepted: Option<Master>,
    attempts: u32,
    publishing: bool,
    installing_update: bool,
    issued: HashSet<String>,
    cancelled_early: VecDeque<String>,
    action_candidates: BTreeMap<Action, ActionFrames>,
    approved_actions: BTreeMap<Action, ActionFrames>,
}
struct Active { ticket: String, cancelled: bool }
#[derive(Clone)]
struct Master { id: String, frame: Arc<Vec<u8>> }
#[derive(Clone)]
struct ActionFrames { id: String, identity: String, frames: Arc<Vec<Vec<u8>>> }

#[derive(Deserialize)]
pub struct ApprovedActions { idle: String, walk: String, petted: String, lifted: String }
impl ApprovedActions {
    fn entries(&self) -> [(Action, &str); 4] {
        [(Action::Idle, &self.idle), (Action::Walk, &self.walk), (Action::Petted, &self.petted), (Action::Lifted, &self.lifted)]
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedNativePackage {
    version: String,
    restored_previous: bool,
    actions: BTreeMap<String, Vec<String>>,
}


#[cfg(windows)]
pub(crate) struct DesktopInstallPermit<'a>(&'a Native);

#[cfg(windows)]
impl Drop for DesktopInstallPermit<'_> {
    fn drop(&mut self) {
        if let Ok(mut session) = self.0.lock() {
            session.installing_update = false;
        }
    }
}

impl Native {
    #[cfg(windows)]
    pub(crate) fn blocks_desktop_update(&self) -> bool {
        self.lock().map_or(true, |s| s.active.is_some() || s.publishing || s.installing_update)
    }

    /// Synchronizes the final installer handoff with native work admission.
    /// Drop rolls back the exclusion if installer launch returns an error.
    #[cfg(windows)]
    pub(crate) fn reserve_desktop_install(&self) -> Result<DesktopInstallPermit<'_>> {
        let mut session = self.lock()?;
        if session.active.is_some() || session.publishing || session.installing_update {
            return Err("update-work-in-progress");
        }
        session.installing_update = true;
        Ok(DesktopInstallPermit(self))
    }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Session>> {
        self.0.lock().map_err(|_| "session-unavailable")
    }
    fn begin(&self, ticket: &str, required_master: Option<&str>) -> Result<(Arc<Gateway>, Option<Master>)> {
        // Renderer supplies correlation only, not a URL, a filesystem path or a prompt.
        if !valid_ticket(ticket) { return Err("invalid-ticket"); }
        let mut state = self.lock()?;
        if state.active.is_some() || state.publishing || state.installing_update { return Err("busy"); }
        if state.issued.contains(ticket) || state.cancelled_early.iter().any(|id| id == ticket) { return Err("cancelled"); }
        if state.attempts >= REQUEST_CAP { return Err("session-limit"); }
        let profile = state.profile.clone().ok_or("profile-missing")?;
        let source = if let Some(id) = required_master {
            if state.pending.is_some() { return Err("master-pending"); }
            Some(state.accepted.as_ref().filter(|x| x.id == id).ok_or("master-not-confirmed")?.clone())
        } else { state.pending = None; None };
        state.attempts += 1;
        state.issued.insert(ticket.to_owned());
        state.active = Some(Active { ticket: ticket.to_owned(), cancelled: false });
        Ok((profile, source))
    }
    fn complete<T>(&self, ticket: &str, outcome: Result<T>, apply: impl FnOnce(&mut Session, &T)) -> Result<T> {
        let mut state = self.lock()?;
        if state.active.as_ref().is_none_or(|a| a.ticket != ticket) { return Err("cancelled"); }
        if state.active.take().is_some_and(|a| a.cancelled) { return Err("cancelled"); }
        let value = outcome?;
        apply(&mut state, &value);
        Ok(value)
    }
}

fn valid_ticket(ticket: &str) -> bool {
    (16..=64).contains(&ticket.len()) && ticket.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogProfile {
    protocol: Protocol,
    api_root: String,
    credential: Option<String>,
    allow_private_http: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    id: String,
    label: String,
    provider: Option<String>,
    is_group: bool,
    verified: bool,
}

#[derive(Serialize)]
pub struct CatalogResponse { models: Vec<CatalogModel>, incomplete: bool }

#[tauri::command]
pub async fn list_image_models(window: tauri::WebviewWindow, profile: CatalogProfile) -> Result<CatalogResponse> {
    if window.label() != "main" { return Err("catalog-unsupported"); }
    if !matches!(profile.protocol, Protocol::Magpie) { return Err("catalog-unsupported"); }
    if profile.api_root.len() > 2048 { return Err("profile-invalid"); }
    let policy = if profile.allow_private_http { TransportPolicy::AllowUnauthenticatedPrivateHttp }
        else { TransportPolicy::HttpsOrLoopback };
    let catalog = pet_gateway::list_magpie_image_models(
        &profile.api_root, profile.credential.as_deref(), policy,
    ).await.map_err(|error| match error {
        GatewayError::EndpointUnsupported(_) => "catalog-unsupported",
        GatewayError::InvalidResponse | GatewayError::ResponseTooLarge => "catalog-invalid",
        other => classify(other),
    })?;
    Ok(CatalogResponse { incomplete: catalog.incomplete, models: catalog.models.into_iter().map(|m| CatalogModel {
        id: m.id, label: m.label, provider: m.provider, is_group: m.is_group, verified: m.verified,
    }).collect() })
}

#[tauri::command]
pub fn set_image_profile(state: State<'_, Native>, profile: ProfileInput) -> Result<()> {
    let ProfileInput { protocol, api_root, model, credential, allow_private_http } = profile;
    if api_root.len() > 2048 { return Err("profile-invalid"); }
    let protocol = match protocol {
        Protocol::Magpie => pet_gateway::Protocol::MagpieImageEditsJson,
        Protocol::Openai => pet_gateway::Protocol::OpenAiImagesEdit,
        Protocol::Gemini => pet_gateway::Protocol::GeminiGenerateContent,
    };
    let policy = if allow_private_http { TransportPolicy::AllowUnauthenticatedPrivateHttp }
        else { TransportPolicy::HttpsOrLoopback };
    let gateway = Gateway::new(&api_root, protocol, &model, credential.as_deref(), policy).map_err(classify)?;
    let mut session = state.lock()?;
    if session.active.is_some() || session.publishing || session.installing_update { return Err("busy"); }
    session.profile = Some(Arc::new(gateway));
    session.pending = None;
    session.accepted = None;
    session.action_candidates.clear();
    session.approved_actions.clear();
    Ok(())
}

#[tauri::command]
pub fn clear_image_profile(state: State<'_, Native>) -> Result<()> {
    let mut session = state.lock()?;
    if session.active.is_some() || session.publishing || session.installing_update { return Err("busy"); }
    session.profile = None;
    session.accepted = None;
    session.pending = None;
    session.action_candidates.clear();
    session.approved_actions.clear();
    Ok(())
}

#[tauri::command]
pub fn abort_image_job(state: State<'_, Native>, ticket: String) -> Result<()> {
    if !valid_ticket(&ticket) { return Err("invalid-ticket"); }
    let mut session = state.lock()?;
    if session.installing_update { return Err("busy"); }
    if let Some(active) = &mut session.active {
        if active.ticket == ticket { active.cancelled = true; return Ok(()); }
    }
    if session.pending.as_ref().is_some_and(|m| m.id == ticket) {
        session.pending = None;
    } else if !session.issued.contains(&ticket) {
        if session.cancelled_early.len() == 48 { session.cancelled_early.pop_front(); }
        session.cancelled_early.push_back(ticket);
    }
    Ok(())
}

#[tauri::command]
pub fn confirm_native_master(state: State<'_, Native>, candidate_id: String) -> Result<()> {
    if candidate_id.len() > 64 { return Err("invalid-ticket"); }
    let mut session = state.lock()?;
    if session.active.is_some() || session.publishing || session.installing_update { return Err("busy"); }
    if session.pending.as_ref().is_none_or(|m| m.id != candidate_id) { return Err("candidate-stale"); }
    session.accepted = session.pending.take();
    session.action_candidates.clear();
    session.approved_actions.clear();
    Ok(())
}

#[tauri::command]
pub fn discard_native_master(state: State<'_, Native>, candidate_id: String) -> Result<()> {
    if candidate_id.len() > 64 { return Err("invalid-ticket"); }
    let mut session = state.lock()?;
    if session.installing_update { return Err("busy"); }
    if session.pending.as_ref().is_some_and(|m| m.id == candidate_id) {
        session.pending = None;
    }
    Ok(())
}

#[tauri::command]
pub async fn request_native_master(state: State<'_, Native>, ticket: String, refs: ReferencePair) -> Result<Candidate> {
    let (gateway, _) = state.begin(&ticket, None)?;
    let result = async {
        let (three, front) = tauri::async_runtime::spawn_blocking(move || {
            Ok::<_, &'static str>((normalize_input(refs.three_view)?, normalize_input(refs.front)?))
        }).await.map_err(|_| "decode-error")??;
        if state.lock()?.active.as_ref().is_some_and(|x| x.cancelled) { return Err("cancelled"); }
        let refs = [ReferenceImage { media: ImageMedia::Png, bytes: &three }, ReferenceImage { media: ImageMedia::Png, bytes: &front }];
        let generated = gateway.generate_reference_image(GenerateRequest { prompt: MASTER_PROMPT, references: &refs })
            .await.map_err(classify)?;
        tauri::async_runtime::spawn_blocking(move || inspected_frames(&generated.bytes, generated.media, false))
            .await.map_err(|_| "decode-error")?
    }.await;
    let reviewed = state.complete(&ticket, result, |s, preview| {
        if let Preview::Usable(frames) = preview {
            if let Some(frame) = frames.first() {
                s.pending = Some(Master { id: ticket.clone(), frame: Arc::new(frame.clone()) });
            }
        }
    })?;
    Ok(reviewed.into_candidate(ticket))
}

#[tauri::command]
pub async fn request_native_action(state: State<'_, Native>, ticket: String, master_id: String, action: Action) -> Result<Candidate> {
    let (gateway, master) = state.begin(&ticket, Some(&master_id))?;
    state.lock()?.action_candidates.remove(&action);
    let result = async {
        let master = master.ok_or("master-not-confirmed")?;
        if state.lock()?.active.as_ref().is_some_and(|x| x.cancelled) { return Err("cancelled"); }
        let refs = [ReferenceImage { media: ImageMedia::Png, bytes: master.frame.as_ref() }];
        let generated = gateway.generate_reference_image(GenerateRequest { prompt: action.prompt(), references: &refs })
            .await.map_err(classify)?;
        tauri::async_runtime::spawn_blocking(move || inspected_frames(&generated.bytes, generated.media, matches!(action, Action::Walk)))
            .await.map_err(|_| "decode-error")?
    }.await;
    let reviewed = state.complete(&ticket, result, |session, preview| {
        if let Preview::Usable(frames) = preview {
            session.action_candidates.insert(action, ActionFrames {
                id: ticket.clone(), identity: master_id, frames: Arc::new(frames.clone()),
            });
        }
    })?;
    Ok(reviewed.into_candidate(ticket))
}

#[tauri::command]
pub fn confirm_native_action(state: State<'_, Native>, candidate_id: String, action: Action) -> Result<()> {
    if !valid_ticket(&candidate_id) { return Err("invalid-ticket"); }
    let mut session = state.lock()?;
    if session.active.is_some() || session.publishing || session.installing_update || session.pending.is_some() { return Err("busy"); }
    let master = session.accepted.as_ref().ok_or("master-not-confirmed")?;
    let candidate = session.action_candidates.get(&action)
        .filter(|f| f.id == candidate_id && f.identity == master.id).ok_or("candidate-stale")?.clone();
    session.action_candidates.remove(&action);
    session.approved_actions.insert(action, candidate);
    Ok(())
}

#[tauri::command]
pub async fn publish_native_package(app: AppHandle, state: State<'_, Native>, master_id: String, clip_ids: ApprovedActions) -> Result<String> {
    let root = app.path().app_data_dir().map_err(|_| "storage-unavailable")?;
    let (master, actions) = {
        let mut session = state.lock()?;
        if session.active.is_some() || session.publishing || session.installing_update || session.pending.is_some() { return Err("busy"); }
        let master = session.accepted.as_ref().filter(|m| m.id == master_id).ok_or("master-not-confirmed")?.clone();
        let mut actions = BTreeMap::new();
        for (action, candidate_id) in clip_ids.entries() {
            let frame = session.approved_actions.get(&action)
                .filter(|a| a.id == candidate_id && a.identity == master.id).ok_or("candidate-stale")?;
            actions.insert(action.id(), frame.frames.clone());
        }
        session.publishing = true;
        (master, actions)
    };
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let pack = OwnedAssetPack {
            identity: &master.id,
            master: master.frame.as_slice(),
            actions: actions.iter().map(|(id, clip)| (*id, clip.as_slice())).collect(),
        };
        Store::open(&root)?.publish(pack)
    }).await.map_err(|_| "storage-unavailable");
    state.lock()?.publishing = false;
    let result = outcome?;
    if result.is_ok() { let _ = app.emit_to("pet-overlay", "pet-package-changed", ()); }
    result
}

#[tauri::command]
pub async fn load_native_package(app: AppHandle) -> Result<Option<LoadedNativePackage>> {
    let root = app.path().app_data_dir().map_err(|_| "storage-unavailable")?;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(pack) = Store::open(&root)?.load()? else { return Ok(None); };
        let actions = pack.actions.into_iter().map(|(id, frames)| {
            (id, frames.iter().map(|f| STANDARD.encode(f)).collect())
        }).collect();
        Ok(Some(LoadedNativePackage { version: pack.version, restored_previous: pack.restored_previous, actions }))
    }).await.map_err(|_| "storage-unavailable")?
}

const MASTER_PROMPT: &str = "The first image is a three-view reference and the second is the same pet's front view. Create exactly one standing full-body realistic desktop pet, preserve face, species, markings and proportions. No text, floor, shadow, decor or props. Transparent RGBA PNG, with padding on all sides.";
impl Action {
    fn id(self) -> &'static str {
        match self { Self::Idle => "idle", Self::Walk => "walk", Self::Petted => "petted", Self::Lifted => "lifted" }
    }
    fn prompt(self) -> &'static str {
        match self {
            Self::Idle => "Use this exact confirmed pet as identity. One natural standing idle pose. Keep shape and markings, no shadows or floor. Full body, transparent RGBA PNG with padding.",
            Self::Walk => "Use this exact confirmed pet as identity. Produce a transparent RGBA PNG sprite sheet of exactly two equal columns, one full-body side-facing pose centered in each half with clear padding. Alternate the raised paws for a loop; same scale and left-facing direction. No grid, caption, floor, shadow, or other objects.",
            Self::Petted => "Use this exact confirmed pet as identity. One full-body pose when petted on the head, with visibly relaxed closed eyes. Transparent RGBA PNG with padding, no floor or shadow.",
            Self::Lifted => "Use this exact confirmed pet as identity. One full-body pose while gently held up, paws dangling, no hands drawn and no floor or shadow. Transparent RGBA PNG with padding.",
        }
    }
}
fn classify(error: GatewayError) -> &'static str {
    match error {
        GatewayError::InvalidConfiguration | GatewayError::InvalidCredential => "profile-invalid",
        GatewayError::InsecureTransport => "transport-insecure",
        GatewayError::Timeout => "timeout-unknown",
        GatewayError::Unreachable => "network",
        GatewayError::Authentication(_) => "authentication",
        GatewayError::RateLimited => "rate-limit",
        GatewayError::MissingInlineImage | GatewayError::EndpointUnsupported(_) => "image-endpoint-unsupported",
        GatewayError::InvalidReference | GatewayError::InvalidRequest => "image-input-invalid",
        GatewayError::InvalidResponse | GatewayError::InvalidImage | GatewayError::ResponseTooLarge => "invalid-output",
        GatewayError::RedirectRefused => "redirect-refused",
        _ => "gateway-error",
    }
}

fn format(media: ImageMedia) -> ImageFormat {
    match media { ImageMedia::Png => ImageFormat::Png, ImageMedia::Jpeg => ImageFormat::Jpeg, ImageMedia::Webp => ImageFormat::WebP }
}
fn decode(bytes: &[u8], expected: ImageMedia) -> Result<DynamicImage> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|_| "decode-error")?;
    if reader.format() != Some(format(expected)) { return Err("decode-error"); }
    let mut caps = Limits::default();
    caps.max_image_width = Some(MAX_INPUT_SIDE);
    caps.max_image_height = Some(MAX_INPUT_SIDE);
    caps.max_alloc = Some(80 * 1024 * 1024);
    reader.limits(caps);
    let mut decoder = reader.into_decoder().map_err(|_| "decode-error")?;
    let (w,h) = decoder.dimensions();
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > MAX_INPUT_PIXELS { return Err("input-too-large"); }
    let orientation = decoder.orientation().map_err(|_| "decode-error")?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| "decode-error")?;
    image.apply_orientation(orientation);
    Ok(image)
}
fn normalize_input(image: WireImage) -> Result<Vec<u8>> {
    let format = match image.mime_type.as_str() {
        "image/png" => ImageMedia::Png, "image/jpeg" => ImageMedia::Jpeg, "image/webp" => ImageMedia::Webp,
        _ => return Err("image-input-invalid"),
    };
    if image.data.is_empty() || image.data.len() > MAX_REFERENCE.div_ceil(3) * 4 { return Err("input-too-large"); }
    let bytes = STANDARD.decode(image.data).map_err(|_| "image-input-invalid")?;
    if bytes.len() > MAX_REFERENCE { return Err("input-too-large"); }
    // Decode and re-encode before network. Removes EXIF/GPS, ICC, comments and file names.
    let scaled = decode(&bytes, format)?.thumbnail(1536, 1536).to_rgba8();
    png(scaled)
}
fn png(image: RgbaImage) -> Result<Vec<u8>> {
    let mut out = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(image).write_to(&mut out, ImageFormat::Png).map_err(|_| "encode-error")?;
    Ok(out.into_inner())
}
fn inspected_frames(bytes: &[u8], media: ImageMedia, walk: bool) -> Result<Preview> {
    match frames(bytes, media, walk) {
        Ok(frames) => Ok(Preview::Usable(frames)),
        Err(reason @ ("transparent-padding-required" | "walk-panels-invalid" | "walk-panels-identical" | "subject-empty")) => {
            let preview = decode(bytes, media)?.thumbnail(FRAME_SIDE, FRAME_SIDE).to_rgba8();
            Ok(Preview::Unusable { png: png(preview)?, reason })
        }
        Err(other) => Err(other),
    }
}
fn frames(bytes: &[u8], media: ImageMedia, walk: bool) -> Result<Vec<Vec<u8>>> {
    let pixels = decode(bytes, media)?.to_rgba8();
    if walk {
        let w = pixels.width();
        let h = pixels.height();
        if w < 32 || w % 2 != 0 || h < 16 { return Err("walk-panels-invalid"); }
        // Verify a fully transparent center seam so a single crossing silhouette is never split.
        let seam = w / 2;
        if (0..h).any(|y| pixels.get_pixel(seam - 1, y)[3] != 0 || pixels.get_pixel(seam, y)[3] != 0) {
            return Err("walk-panels-invalid");
        }
        let a = crop_subject(imageops::crop_imm(&pixels, 0, 0, seam, h).to_image())?;
        let b = crop_subject(imageops::crop_imm(&pixels, seam, 0, seam, h).to_image())?;
        // Shared scale and ground anchor avoid frame-by-frame growth or jumping.
        let max_side = a.width().max(a.height()).max(b.width()).max(b.height());
        let a = png(place_frame(a, max_side))?;
        let b = png(place_frame(b, max_side))?;
        if a == b { return Err("walk-panels-identical"); }
        Ok(vec![a, b])
    } else {
        let subject = crop_subject(pixels)?;
        let max_side = subject.width().max(subject.height());
        Ok(vec![png(place_frame(subject, max_side))?])
    }
}
fn crop_subject(mut pixels: RgbaImage) -> Result<RgbaImage> {
    let (width, height) = pixels.dimensions();
    let (mut left, mut top, mut right, mut bottom) = (width, height, 0, 0);
    let (mut transparent, mut visible) = (0, 0);
    for (x,y,p) in pixels.enumerate_pixels_mut() {
        let alpha = p[3];
        if alpha == 0 { transparent += 1; p.0 = [0; 4]; }
        if alpha > 0 { left = left.min(x); top = top.min(y); right = right.max(x); bottom = bottom.max(y); }
        if alpha >= 128 { visible += 1; }
    }
    if visible < 16 || left >= right || top >= bottom { return Err("subject-empty"); }
    if transparent < 16 || left == 0 || right + 1 == width || top == 0 || bottom + 1 == height {
        return Err("transparent-padding-required");
    }
    Ok(imageops::crop_imm(&pixels, left, top, right - left + 1, bottom - top + 1).to_image())
}
fn place_frame(crop: RgbaImage, shared_max_side: u32) -> RgbaImage {
    let width = (crop.width() * 464 / shared_max_side).max(1);
    let height = (crop.height() * 464 / shared_max_side).max(1);
    let resized = imageops::resize(&crop, width, height, imageops::FilterType::Lanczos3);
    let mut canvas = RgbaImage::new(FRAME_SIDE, FRAME_SIDE);
    let x = i64::from((FRAME_SIDE - resized.width()) / 2);
    let y = i64::from(FRAME_SIDE - 12 - resized.height());
    // Copy onto a transparent canvas; do not infer foreground/background or hallucinate alpha.
    imageops::replace(&mut canvas, &resized, x, y);
    canvas
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn patch(w: u32, h: u32, left: u32, top: u32) -> RgbaImage {
        let mut canvas = RgbaImage::new(w, h);
        for y in top..top + 8 {
            for x in left..left + 10 { canvas.put_pixel(x, y, Rgba([180, 90, 60, 255])); }
        }
        canvas
    }

    #[test]
    fn normalize_aligns_on_transparent_canvas_without_fabricating_alpha() {
        let p = patch(32, 32, 8, 8);
        let b = frames(&png(p).unwrap(), ImageMedia::Png, false).unwrap();
        let image = decode(&b[0], ImageMedia::Png).unwrap().to_rgba8();
        assert_eq!(image.dimensions(), (512, 512));
        assert_eq!(image.get_pixel(0, 0).0, [0; 4]);
        assert!(image.enumerate_pixels().any(|(x,y,p)| (220..=290).contains(&x) && y == 499 && p[3] > 128));
    }

    #[test]
    fn invalid_or_opaque_images_are_not_assets() {
        let flat = RgbaImage::from_pixel(32, 32, Rgba([255, 0, 0, 255]));
        let encoded = png(flat).unwrap();
        assert_eq!(frames(&encoded, ImageMedia::Png, false), Err("transparent-padding-required"));
        let quality = inspected_frames(&encoded, ImageMedia::Png, false).unwrap().into_candidate("test".into());
        assert_eq!(quality.quality_issue, Some("transparent-padding-required"));
        assert_eq!(quality.frames.len(), 1);
        assert_eq!(frames(&[1,2], ImageMedia::Png, false), Err("decode-error"));
        let empty = RgbaImage::new(32, 32);
        assert_eq!(frames(&png(empty).unwrap(), ImageMedia::Png, false), Err("subject-empty"));
    }

    #[test]
    fn walking_requires_two_distinct_sprite_panels() {
        let mut two = patch(64, 32, 8, 8);
        for y in 8..18 {
            for x in 40..56 { two.put_pixel(x, y, Rgba([180, 90, 60, 255])); }
        }
        let b = frames(&png(two.clone()).unwrap(), ImageMedia::Png, true).unwrap();
        assert_ne!(b[0], b[1]);
        two.put_pixel(31, 12, Rgba([80, 90, 60, 255]));
        assert_eq!(frames(&png(two).unwrap(), ImageMedia::Png, true), Err("walk-panels-invalid"));
    }

    #[test]
    fn profile_cannot_send_action_without_native_approval_and_never_uses_stale_result() {
        let native = Native::default();
        let client = Gateway::new("http://127.0.0.1:8080/v1", pet_gateway::Protocol::OpenAiImagesEdit,
            "synthetic-only", None, TransportPolicy::HttpsOrLoopback).unwrap();
        native.lock().unwrap().profile = Some(Arc::new(client));
        let id = "synthetic-master-0001";
        assert!(matches!(native.begin("synthetic-action-0001", Some(id)), Err("master-not-confirmed")));
        native.begin(id, None).unwrap();
        native.lock().unwrap().active.as_mut().unwrap().cancelled = true;
        assert!(matches!(native.complete(id, Ok(()), |_, _| panic!("cancelled cannot apply")), Err("cancelled")));
        assert!(native.lock().unwrap().active.is_none());
        assert_eq!(native.lock().unwrap().attempts, 1);
    }
}

#[cfg(all(test, windows))]
#[test]
fn desktop_install_work_exclusion_covers_native_publication_and_job_admission() {
    let native = Native::default();
    native.lock().expect("lock").publishing = true;
    assert!(matches!(native.reserve_desktop_install(), Err("update-work-in-progress")));
    native.lock().expect("lock").publishing = false;

    let permit = native.reserve_desktop_install().expect("reserve installer handoff");
    assert!(native.blocks_desktop_update());
    assert!(matches!(native.begin("session-12345678", None), Err("busy")));
    drop(permit);
    assert!(!native.blocks_desktop_update());
}
