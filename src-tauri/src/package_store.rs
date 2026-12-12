//! App-owned immutable PNG packages with an atomic SQLite active pointer.
//! No path provided by the renderer is used by this module.
use image::{ImageFormat, ImageReader, Limits};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

type Result<T> = std::result::Result<T, &'static str>;
const MAX_PNG_BYTES: u64 = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 32 * 1024;
const SCHEMA: u32 = 1;
const PET: &str = "local-pet";
const SPECS: [(&str, usize, u32, bool); 4] = [
    ("idle", 1, 1000, true), ("walk", 2, 125, true),
    ("petted", 1, 500, false), ("lifted", 1, 1000, true),
];
static NEXT: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    pet_id: String,
    identity_version: String,
    package_version: String,
    master: Frame,
    actions: BTreeMap<String, Clip>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Clip {
    presentation_type: String,
    #[serde(rename = "loop")]
    loops: bool,
    frames: Vec<Frame>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Frame {
    path: String,
    sha256: String,
    duration_ms: u32,
    anchor: [f32; 2],
    head_hitbox: Option<[f32; 4]>,
}

pub struct OwnedAssetPack<'a> {
    pub identity: &'a str,
    pub master: &'a [u8],
    pub actions: BTreeMap<&'static str, &'a [Vec<u8>]>,
}

pub struct LoadedPack {
    pub version: String,
    pub restored_previous: bool,
    pub actions: BTreeMap<String, Vec<Vec<u8>>>,
}

pub struct Store { directories: PathBuf, database: Connection }

impl Store {
    pub fn open(root: &Path) -> Result<Self> {
        fs::create_dir_all(root).map_err(|_| "storage-unavailable")?;
        owned_directory(root)?;
        let directories = root.join("action-packages-v1");
        match fs::create_dir(&directories) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(_) => return Err("storage-unavailable"),
        }
        owned_directory(&directories)?;
        let index = root.join("action-index-v1.sqlite3");
        match fs::symlink_metadata(&index) {
            Ok(metadata) if !metadata.file_type().is_file() => return Err("storage-unavailable"),
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err("storage-unavailable"),
        }
        let database = Connection::open_with_flags(index, OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_NOFOLLOW)
            .map_err(|_| "storage-unavailable")?;
        database.execute_batch(
            "PRAGMA synchronous=FULL;
             CREATE TABLE IF NOT EXISTS active_bundle (
                  id INTEGER PRIMARY KEY CHECK(id=1), current TEXT NOT NULL, previous TEXT
             );"
        ).map_err(|_| "storage-unavailable")?;
        Ok(Self { directories, database })
    }

    pub fn publish(&mut self, pack: OwnedAssetPack<'_>) -> Result<String> {
        if !valid_id(pack.identity) || pack.actions.len() != SPECS.len() { return Err("invalid-package"); }
        let version = format!("p-{}-{}-{}", SystemTime::now().duration_since(UNIX_EPOCH)
            .map_err(|_| "storage-unavailable")?.as_nanos(), std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
        let staging = self.directories.join(format!(".staging-{version}"));
        let final_dir = self.directories.join(&version);
        fs::create_dir(&staging).map_err(|_| "storage-unavailable")?;
        let mut staging_guard = Staging { directory: staging, cleanup: true };
        let mut manifest = Manifest {
            schema_version: SCHEMA, pet_id: PET.into(), identity_version: pack.identity.into(),
            package_version: version.clone(), master: put_frame(&staging_guard.directory, "master.png".into(), 0, pack.master)?,
            actions: BTreeMap::new(),
        };
        for (id, count, duration, loops) in SPECS {
            let input = pack.actions.get(id).ok_or("invalid-package")?;
            if input.len() != count { return Err("invalid-package"); }
            let mut frames = Vec::with_capacity(count);
            for (idx, bytes) in input.iter().enumerate() {
                let name = frame_path(id, idx);
                frames.push(put_frame(&staging_guard.directory, name, duration, bytes)?);
            }
            if count == 2 && frames[0].sha256 == frames[1].sha256 { return Err("invalid-package"); }
            manifest.actions.insert(id.to_owned(), Clip { presentation_type: "png-sequence".into(), loops, frames });
        }
        let bytes = serde_json::to_vec_pretty(&manifest).map_err(|_| "invalid-package")?;
        durable_new(&staging_guard.directory.join("manifest.json"), &bytes)?;
        sync_directory(&staging_guard.directory)?;
        if fs::symlink_metadata(&final_dir).is_ok() { return Err("storage-unavailable"); }
        fs::rename(&staging_guard.directory, &final_dir).map_err(|_| "storage-unavailable")?;
        staging_guard.cleanup = false;
        sync_directory(&self.directories)?;
        // Validate the exact immutable final files before swapping the only active pointer.
        read_package(&self.directories, &version)?;
        let tx = self.database.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "storage-unavailable")?;
        let old = pointers(&tx)?;
        let previous = old.and_then(|(current, previous)| {
            if valid_id(&current) && read_package(&self.directories, &current).is_ok() { Some(current) }
            else { previous.filter(|id| valid_id(id) && read_package(&self.directories, id).is_ok()) }
        });
        tx.execute(
            "INSERT INTO active_bundle (id,current,previous) VALUES (1,?1,?2)
              ON CONFLICT(id) DO UPDATE SET current=excluded.current,previous=excluded.previous",
            params![version, previous],
        ).map_err(|_| "storage-unavailable")?;
        tx.commit().map_err(|_| "storage-unavailable")?;
        Ok(version)
    }

    pub fn load(&self) -> Result<Option<LoadedPack>> {
        let Some((current, previous)) = pointers(&self.database)? else { return Ok(None); };
        if let Ok(pkg) = read_package(&self.directories, &current) { return Ok(Some(pkg)); }
        if let Some(previous) = previous {
            if let Ok(mut recovered) = read_package(&self.directories, &previous) {
                recovered.restored_previous = true;
                return Ok(Some(recovered));
            }
        }
        Err("no-valid-package")
    }
}

fn pointers(db: &Connection) -> Result<Option<(String, Option<String>)>> {
    db.query_row("SELECT current,previous FROM active_bundle WHERE id=1", [], |row| {
        Ok((row.get(0)?, row.get(1)?))
    }).optional().map_err(|_| "storage-unavailable")
}

struct Staging { directory: PathBuf, cleanup: bool }
impl Drop for Staging {
    fn drop(&mut self) {
        if self.cleanup { let _ = fs::remove_dir_all(&self.directory); }
    }
}

fn owned_directory(path: &Path) -> Result<()> {
    let details = fs::symlink_metadata(path).map_err(|_| "storage-unavailable")?;
    if details.file_type().is_dir() { Ok(()) } else { Err("storage-unavailable") }
}
fn valid_id(id: &str) -> bool {
    (16..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}
fn digest(data: &[u8]) -> String { format!("{:x}", Sha256::digest(data)) }
fn frame_path(id: &str, idx: usize) -> String { format!("{id}-{idx}.png") }

fn durable_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut f = OpenOptions::new().write(true).create_new(true).open(path).map_err(|_| "storage-unavailable")?;
    f.write_all(bytes).and_then(|_| f.sync_all()).map_err(|_| "storage-unavailable")
}
#[cfg(unix)]
fn sync_directory(path: &Path) -> Result<()> {
    File::open(path).and_then(|directory| directory.sync_all()).map_err(|_| "storage-unavailable")
}
#[cfg(not(unix))]
fn sync_directory(_path: &Path) -> Result<()> { Ok(()) }

fn read_owned_file(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let details = fs::symlink_metadata(path).map_err(|_| "invalid-package")?;
    if !details.file_type().is_file() || details.len() == 0 || details.len() > limit { return Err("invalid-package"); }
    let file = File::open(path).map_err(|_| "invalid-package")?;
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes).map_err(|_| "invalid-package")?;
    if bytes.is_empty() || bytes.len() as u64 > limit { return Err("invalid-package"); }
    Ok(bytes)
}
fn validate_png(data: &[u8]) -> Result<()> {
    if data.is_empty() || data.len() as u64 > MAX_PNG_BYTES { return Err("invalid-package"); }
    let mut reader = ImageReader::new(Cursor::new(data)).with_guessed_format().map_err(|_| "invalid-package")?;
    if reader.format() != Some(ImageFormat::Png) { return Err("invalid-package"); }
    let mut limits = Limits::default();
    limits.max_image_width = Some(512);
    limits.max_image_height = Some(512);
    limits.max_alloc = Some(4 * 1024 * 1024);
    reader.limits(limits);
    let png = reader.decode().map_err(|_| "invalid-package")?.to_rgba8();
    if png.dimensions() != (512, 512)
        || !png.pixels().any(|pixel| pixel[3] == 0) || !png.pixels().any(|pixel| pixel[3] >= 128) {
        return Err("invalid-package");
    }
    Ok(())
}
const ANCHOR: [f32; 2] = [0.5, 500.0 / 512.0];
fn put_frame(root: &Path, path: String, duration_ms: u32, data: &[u8]) -> Result<Frame> {
    validate_png(data)?;
    durable_new(&root.join(&path), data)?;
    Ok(Frame { path, sha256: digest(data), duration_ms, anchor: ANCHOR, head_hitbox: None })
}
fn verify_frame(root: &Path, frame: Frame, path: &str, duration: u32) -> Result<Vec<u8>> {
    if frame.path != path || frame.duration_ms != duration || frame.anchor != ANCHOR
        || frame.head_hitbox.is_some() { return Err("invalid-package"); }
    let bytes = read_owned_file(&root.join(path), MAX_PNG_BYTES)?;
    if digest(&bytes) != frame.sha256 { return Err("invalid-package"); }
    validate_png(&bytes)?;
    Ok(bytes)
}

fn read_package(root: &Path, id: &str) -> Result<LoadedPack> {
    if !valid_id(id) { return Err("invalid-package"); }
    let directory = root.join(id);
    owned_directory(&directory)?;
    let bytes = read_owned_file(&directory.join("manifest.json"), MAX_MANIFEST_BYTES)?;
    let mut manifest: Manifest = serde_json::from_slice(&bytes).map_err(|_| "invalid-package")?;
    if manifest.schema_version != SCHEMA || manifest.package_version != id || manifest.pet_id != PET ||
        !valid_id(&manifest.identity_version) || manifest.actions.len() != SPECS.len() {
        return Err("invalid-package");
    }
    verify_frame(&directory, manifest.master, "master.png", 0)?;
    let mut actions = BTreeMap::new();
    for (name, count, duration, loops) in SPECS {
        let clip = manifest.actions.remove(name).ok_or("invalid-package")?;
        if clip.presentation_type != "png-sequence" || clip.frames.len() != count || clip.loops != loops {
            return Err("invalid-package");
        }
        let verified: Vec<_> = clip.frames.into_iter().enumerate()
            .map(|(i,f)| verify_frame(&directory, f, &frame_path(name,i), duration)).collect::<Result<_>>()?;
        if count == 2 && validated_duplicate(&verified) { return Err("invalid-package"); }
        actions.insert(name.to_owned(), verified);
    }
    Ok(LoadedPack { version: id.into(), restored_previous: false, actions })
}

fn validated_duplicate(frames: &[Vec<u8>]) -> bool { frames[0] == frames[1] }

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, Rgba, RgbaImage};

    struct Sandbox(PathBuf);
    impl Sandbox {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "pet-pack-test-{}-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Sandbox {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn image(tint: u8) -> Vec<u8> {
        let mut frame = RgbaImage::new(512, 512);
        for y in 100..150 { for x in 200..230 { frame.put_pixel(x,y,Rgba([tint,20,20,255])); } }
        let mut out = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(frame).write_to(&mut out,ImageFormat::Png).unwrap();
        out.into_inner()
    }
    fn package<'a>(master: &'a [u8], moving: &'a [Vec<u8>], idle: &'a [Vec<u8>]) -> OwnedAssetPack<'a> {
        OwnedAssetPack { identity: "test-master-version-a", master,
            actions: [("idle", idle), ("walk", moving), ("petted", idle), ("lifted", idle)].into_iter().collect() }
    }

    #[test]
    fn published_bundle_reopens_with_metadata_and_no_source_or_secrets() {
        let temp = Sandbox::new();
        let master = image(1); let walk = [image(2), image(3)]; let still = [image(4)];
        let mut store = Store::open(&temp.0).unwrap();
        assert!(store.load().unwrap().is_none());
        let published = store.publish(package(&master,&walk,&still)).unwrap();
        drop(store);
        let reopened = Store::open(&temp.0).unwrap().load().unwrap().unwrap();
        assert_eq!(reopened.version, published);
        assert_eq!(reopened.actions["walk"], walk.to_vec());
        assert!(!reopened.restored_previous);
        let dir = temp.0.join("action-packages-v1").join(published);
        let names = fs::read_dir(dir).unwrap().map(|x| x.unwrap().file_name().to_string_lossy().to_string())
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(names, ["manifest.json","master.png","idle-0.png","walk-0.png","walk-1.png","petted-0.png","lifted-0.png"]
            .map(String::from).into_iter().collect::<std::collections::BTreeSet<_>>());
    }

    #[test]
    fn partial_save_and_pointer_failure_keep_existing_bundle() {
        let temp = Sandbox::new();
        let mut store = Store::open(&temp.0).unwrap();
        let master = image(1); let walk = [image(2), image(3)]; let still = [image(4)];
        let old = store.publish(package(&master,&walk,&still)).unwrap();
        assert_eq!(store.publish(package(&master,&[image(2), vec![8,9]],&still)), Err("invalid-package"));
        assert_eq!(store.load().unwrap().unwrap().version, old);
        store.database.execute_batch("CREATE TRIGGER stop_publish BEFORE UPDATE ON active_bundle
          BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;").unwrap();
        assert_eq!(store.publish(package(&master,&walk,&still)), Err("storage-unavailable"));
        drop(store);
        assert_eq!(Store::open(&temp.0).unwrap().load().unwrap().unwrap().version, old);
    }

    #[test]
    fn reopen_falls_back_when_latest_has_corruption_path_escape_or_unknown_schema() {
        let temp = Sandbox::new();
        let mut store = Store::open(&temp.0).unwrap();
        let master = image(1); let walk = [image(2), image(3)]; let still = [image(4)];
        let old = store.publish(package(&master,&walk,&still)).unwrap();
        let version = store.publish(package(&master,&walk,&still)).unwrap();
        let candidate = temp.0.join("action-packages-v1").join(version);
        let manifest_path = candidate.join("manifest.json");
        let text = fs::read_to_string(&manifest_path).unwrap();
        let poison = text.replace("walk-0.png","../../elsewhere.png");
        fs::write(&manifest_path, poison).unwrap();
        let recovered = store.load().unwrap().unwrap();
        assert_eq!(recovered.version,old);
        assert!(recovered.restored_previous);
        fs::write(&manifest_path, text.replace("\"schemaVersion\": 1","\"schemaVersion\": 2")).unwrap();
        assert!(store.load().unwrap().unwrap().restored_previous);
        fs::write(&manifest_path, text).unwrap();
        fs::write(candidate.join("walk-0.png"), b"not-a-png").unwrap();
        drop(store);
        assert!(Store::open(&temp.0).unwrap().load().unwrap().unwrap().restored_previous);
    }
}
