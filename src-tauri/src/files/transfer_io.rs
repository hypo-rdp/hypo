use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tokio::fs::{self, File, OpenOptions};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};

pub const DEFAULT_CHUNK_SIZE: usize = 131_072; // 128 KB

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedSendFile {
    pub transfer_id: String,
    pub filename: String,
    pub path: String,
    pub size: u64,
    pub chunk_size: usize,
    pub total_chunks: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedReceiveFile {
    pub transfer_id: String,
    pub final_path: String,
    pub part_path: String,
}

struct OutgoingEntry {
    path: PathBuf,
    size: u64,
    chunk_size: usize,
}

struct IncomingEntry {
    part_path: PathBuf,
    final_path: PathBuf,
    chunk_size: usize,
    expected_sha256: String,
}

#[derive(Default)]
pub struct FileTransferIoState {
    outgoing: Mutex<HashMap<String, OutgoingEntry>>,
    incoming: Mutex<HashMap<String, IncomingEntry>>,
    media_registry: Mutex<HashMap<String, PathBuf>>,
}

pub fn guess_mime_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("svg") => "image/svg+xml",
        Some("mp4") | Some("m4v") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("mkv") => "video/x-matroska",
        Some("avi") => "video/x-msvideo",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") | Some("oga") | Some("opus") => "audio/ogg",
        Some("m4a") | Some("aac") => "audio/mp4",
        Some("flac") => "audio/flac",
        Some("pdf") => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// Sanitizes untrusted remote filenames to prevent path traversal and invalid Windows names.
pub fn sanitize_filename(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("dosya");

    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();

    let trimmed = cleaned.trim_matches(|c| c == '.' || c == ' ');
    if trimmed.is_empty() {
        "dosya.bin".to_string()
    } else {
        trimmed.to_string()
    }
}

fn uniquify_path(dir: &Path, filename: &str) -> PathBuf {
    let candidate = dir.join(filename);
    if !candidate.exists() {
        return candidate;
    }
    let p = Path::new(filename);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("dosya");
    let ext = p.extension().and_then(|s| s.to_str());
    for i in 1..10_000u32 {
        let name = match ext {
            Some(e) => format!("{stem} ({i}).{e}"),
            None => format!("{stem} ({i})"),
        };
        let next = dir.join(name);
        if !next.exists() {
            return next;
        }
    }
    dir.join(format!("{stem}_{}", uuid::Uuid::new_v4()))
}

pub async fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file = File::open(path)
        .await
        .map_err(|e| format!("Dosya açılamadı: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 262_144];
    loop {
        let n = file
            .read(&mut buf)
            .await
            .map_err(|e| format!("Okuma hatası: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

impl FileTransferIoState {
    pub async fn prepare_send(
        &self,
        path_str: &str,
        chunk_size: Option<usize>,
    ) -> Result<PreparedSendFile, String> {
        let path = PathBuf::from(path_str);
        let meta = fs::metadata(&path)
            .await
            .map_err(|e| format!("Dosya bulunamadı: {e}"))?;
        if !meta.is_file() {
            return Err("Yalnızca dosyalar gönderilebilir".into());
        }
        let size = meta.len();
        let csize = chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE).clamp(16_384, 524_288);
        let total_chunks = if size == 0 {
            1
        } else {
            size.div_ceil(csize as u64)
        };
        let sha256 = compute_file_sha256(&path).await?;
        let filename = path
            .file_name()
            .and_then(|s| s.to_str())
            .map(sanitize_filename)
            .unwrap_or_else(|| "dosya.bin".into());
        let transfer_id = uuid::Uuid::new_v4().to_string();

        self.outgoing.lock().insert(
            transfer_id.clone(),
            OutgoingEntry {
                path: path.clone(),
                size,
                chunk_size: csize,
            },
        );

        Ok(PreparedSendFile {
            transfer_id,
            filename,
            path: path.to_string_lossy().to_string(),
            size,
            chunk_size: csize,
            total_chunks,
            sha256,
        })
    }

    pub async fn read_chunk(
        &self,
        transfer_id: &str,
        chunk_index: u64,
    ) -> Result<Vec<u8>, String> {
        let (path, size, chunk_size) = {
            let map = self.outgoing.lock();
            let entry = map
                .get(transfer_id)
                .ok_or_else(|| "Aktif gönderim bulunamadı".to_string())?;
            (entry.path.clone(), entry.size, entry.chunk_size)
        };

        if size == 0 && chunk_index == 0 {
            return Ok(Vec::new());
        }

        let offset = chunk_index
            .checked_mul(chunk_size as u64)
            .ok_or_else(|| "Geçersiz parça indeksi".to_string())?;
        if offset >= size {
            return Err("Parça dosya boyutunu aşıyor".into());
        }

        let to_read = ((size - offset).min(chunk_size as u64)) as usize;
        let mut file = File::open(&path)
            .await
            .map_err(|e| format!("Dosya açılamadı: {e}"))?;
        file.seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| format!("Seek hatası: {e}"))?;
        let mut buf = vec![0u8; to_read];
        file.read_exact(&mut buf)
            .await
            .map_err(|e| format!("Parça okunamadı: {e}"))?;
        Ok(buf)
    }

    pub async fn prepare_receive(
        &self,
        transfer_id: String,
        filename: &str,
        expected_sha256: String,
        chunk_size: Option<usize>,
        dest_dir: &str,
    ) -> Result<PreparedReceiveFile, String> {
        let dir = PathBuf::from(dest_dir);
        fs::create_dir_all(&dir)
            .await
            .map_err(|e| format!("İndirme klasörü oluşturulamadı: {e}"))?;

        let safe = sanitize_filename(filename);
        let final_path = uniquify_path(&dir, &safe);
        let part_path = dir.join(format!("{safe}.{transfer_id}.hypo.part"));
        let csize = chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE).clamp(16_384, 524_288);

        // Create/truncate partial file
        let _ = File::create(&part_path)
            .await
            .map_err(|e| format!("Geçici dosya oluşturulamadı: {e}"))?;

        self.incoming.lock().insert(
            transfer_id.clone(),
            IncomingEntry {
                part_path: part_path.clone(),
                final_path: final_path.clone(),
                chunk_size: csize,
                expected_sha256,
            },
        );

        Ok(PreparedReceiveFile {
            transfer_id,
            final_path: final_path.to_string_lossy().to_string(),
            part_path: part_path.to_string_lossy().to_string(),
        })
    }

    pub async fn write_chunk(
        &self,
        transfer_id: &str,
        chunk_index: u64,
        bytes: &[u8],
    ) -> Result<(), String> {
        let (part_path, chunk_size) = {
            let map = self.incoming.lock();
            let entry = map
                .get(transfer_id)
                .ok_or_else(|| "Aktif indirme bulunamadı".to_string())?;
            (entry.part_path.clone(), entry.chunk_size)
        };

        let offset = chunk_index
            .checked_mul(chunk_size as u64)
            .ok_or_else(|| "Geçersiz parça indeksi".to_string())?;
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .open(&part_path)
            .await
            .map_err(|e| format!("Geçici dosya açılamadı: {e}"))?;
        file.seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| format!("Seek hatası: {e}"))?;
        file.write_all(bytes)
            .await
            .map_err(|e| format!("Parça yazılamadı: {e}"))?;
        file.flush().await.map_err(|e| format!("Flush hatası: {e}"))?;
        Ok(())
    }

    pub async fn finalize_receive(&self, transfer_id: &str) -> Result<String, String> {
        let entry = self
            .incoming
            .lock()
            .remove(transfer_id)
            .ok_or_else(|| "Aktif indirme bulunamadı".to_string())?;

        if !entry.expected_sha256.is_empty() {
            let actual = compute_file_sha256(&entry.part_path).await?;
            if !actual.eq_ignore_ascii_case(&entry.expected_sha256) {
                let _ = fs::remove_file(&entry.part_path).await;
                return Err(format!(
                    "SHA-256 doğrulama başarısız! Beklenen: {}, Alınan: {}",
                    entry.expected_sha256, actual
                ));
            }
        }

        fs::rename(&entry.part_path, &entry.final_path)
            .await
            .map_err(|e| format!("Dosya taşınamadı: {e}"))?;

        Ok(entry.final_path.to_string_lossy().to_string())
    }

    pub async fn cancel_transfer(&self, transfer_id: &str) {
        self.outgoing.lock().remove(transfer_id);
        let entry = self.incoming.lock().remove(transfer_id);
        if let Some(entry) = entry {
            let _ = fs::remove_file(&entry.part_path).await;
        }
    }

    /// Saves in-memory media bytes (voice notes, screenshots, screen recordings) to a temp cache file
    /// and prepares a standard chunked P2P transfer for it.
    pub async fn prepare_send_bytes(
        &self,
        filename: &str,
        data: &[u8],
        chunk_size: Option<usize>,
    ) -> Result<PreparedSendFile, String> {
        let safe = sanitize_filename(filename);
        let cache_dir = std::env::temp_dir().join("hypo-chat-cache");
        fs::create_dir_all(&cache_dir)
            .await
            .map_err(|e| format!("Geçici önbellek oluşturulamadı: {e}"))?;
        let unique_path = cache_dir.join(format!("{}_{}", uuid::Uuid::new_v4(), safe));
        fs::write(&unique_path, data)
            .await
            .map_err(|e| format!("Geçici dosya yazılamadı: {e}"))?;
        let mut prep = self
            .prepare_send(&unique_path.to_string_lossy(), chunk_size)
            .await?;
        prep.filename = safe;
        Ok(prep)
    }

    pub async fn save_bytes_to_path(path_str: &str, data: &[u8]) -> Result<String, String> {
        let path = PathBuf::from(path_str);
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .await
                    .map_err(|e| format!("Klasör oluşturulamadı: {e}"))?;
            }
        }
        fs::write(&path, data)
            .await
            .map_err(|e| format!("Dosya kaydedilemedi: {e}"))?;
        Ok(path.to_string_lossy().to_string())
    }

    /// Registers a verified local file path in the strict media allowlist and returns a
    /// `http://hypo-media.localhost/media/<id>` URL suitable for Range-based video/audio playback.
    pub fn register_media_path(&self, path_str: &str) -> Result<String, String> {
        let path = PathBuf::from(path_str);
        if !path.is_file() {
            return Err("Medya dosyası bulunamadı".into());
        }
        let canon = std::fs::canonicalize(&path).unwrap_or(path);
        let mut reg = self.media_registry.lock();
        for (existing_id, existing_path) in reg.iter() {
            if existing_path == &canon {
                return Ok(format!("http://hypo-media.localhost/media/{existing_id}"));
            }
        }
        let id = uuid::Uuid::new_v4().to_string();
        reg.insert(id.clone(), canon);
        Ok(format!("http://hypo-media.localhost/media/{id}"))
    }

    pub fn resolve_media_path(&self, id: &str) -> Option<PathBuf> {
        self.media_registry.lock().get(id).cloned()
    }
}

/// Safely opens an external HTTP(S) URL in the user's default system browser.
pub fn open_external_url(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("Yalnızca http:// veya https:// bağlantıları açılabilir".into());
    }
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        unsafe {
            let res = ShellExecuteW(
                None,
                &HSTRING::from("open"),
                &HSTRING::from(trimmed),
                None,
                None,
                SW_SHOWNORMAL,
            );
            if (res.0 as isize) <= 32 {
                return Err(format!("Bağlantı açılamadı: {trimmed}"));
            }
        }
    }
    Ok(())
}

/// Opens the containing folder of a downloaded file in Windows Explorer (with the file selected),
/// cleanly handling spaces, parentheses, and Turkish Unicode paths via Win32 Shell API.
pub fn reveal_in_explorer(path: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Win32::System::Com::{
            CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED,
        };
        use windows::Win32::UI::Shell::{
            ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems, ShellExecuteW,
        };
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let target = PathBuf::from(path);
        let normalized = target.to_string_lossy().replace('/', "\\");

        // If target is a file that exists, open its parent folder and highlight the file via SHOpenFolderAndSelectItems
        if target.is_file() {
            let mut opened = false;
            unsafe {
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                let hpath = HSTRING::from(&normalized);
                let pidl = ILCreateFromPathW(&hpath);
                if !pidl.is_null() {
                    if SHOpenFolderAndSelectItems(pidl, None, 0).is_ok() {
                        opened = true;
                    }
                    ILFree(Some(pidl));
                }
                CoUninitialize();
            }
            if opened {
                return Ok(());
            }
        }

        // Fallback (or if `path` is already a folder or file was moved): open the containing folder directly
        let dir_to_open: PathBuf = if target.is_dir() {
            target
        } else {
            target
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| {
                    dirs::desktop_dir()
                        .or_else(dirs::download_dir)
                        .unwrap_or_else(|| PathBuf::from("."))
                })
        };
        let dir_str = dir_to_open.to_string_lossy().replace('/', "\\");
        unsafe {
            let res = ShellExecuteW(
                None,
                &HSTRING::from("open"),
                &HSTRING::from(&dir_str),
                None,
                None,
                SW_SHOWNORMAL,
            );
            if (res.0 as isize) <= 32 {
                return Err(format!("Klasör açılamadı: {dir_str}"));
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = path;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_filename_blocks_traversal() {
        assert_eq!(sanitize_filename("../../Windows/System32/cmd.exe"), "cmd.exe");
        assert_eq!(sanitize_filename("a<b>c:d\"e|f?.txt"), "a_b_c_d_e_f_.txt");
        assert_eq!(sanitize_filename("..."), "dosya.bin");
    }

    #[tokio::test]
    async fn test_chunked_file_transfer_roundtrip_and_sha256() {
        let tmp = std::env::temp_dir().join(format!("hypo_ft_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).await.unwrap();
        let src_path = tmp.join("sample.bin");
        let dst_dir = tmp.join("downloads");

        // 300 KB deterministic payload (~3 chunks of 128 KB)
        let payload: Vec<u8> = (0..300_000usize).map(|i| (i % 251) as u8).collect();
        fs::write(&src_path, &payload).await.unwrap();

        let io = FileTransferIoState::default();
        let prep = io
            .prepare_send(src_path.to_str().unwrap(), Some(131_072))
            .await
            .unwrap();
        assert_eq!(prep.total_chunks, 3);
        assert_eq!(prep.size, 300_000);

        let rx_id = "rx_test_1".to_string();
        io.prepare_receive(
            rx_id.clone(),
            "../evil/sample.bin",
            prep.sha256.clone(),
            Some(131_072),
            dst_dir.to_str().unwrap(),
        )
        .await
        .unwrap();

        for idx in 0..prep.total_chunks {
            let chunk = io.read_chunk(&prep.transfer_id, idx).await.unwrap();
            io.write_chunk(&rx_id, idx, &chunk).await.unwrap();
        }

        let final_path = io.finalize_receive(&rx_id).await.unwrap();
        assert!(final_path.ends_with("sample.bin"));
        let received = fs::read(&final_path).await.unwrap();
        assert_eq!(received, payload);

        // Corrupt hash must fail and delete partial file
        let bad_id = "rx_bad".to_string();
        let bad_prep = io
            .prepare_receive(
                bad_id.clone(),
                "bad.bin",
                "0000000000000000".into(),
                Some(131_072),
                dst_dir.to_str().unwrap(),
            )
            .await
            .unwrap();
        io.write_chunk(&bad_id, 0, b"corrupted").await.unwrap();
        assert!(io.finalize_receive(&bad_id).await.is_err());
        assert!(!Path::new(&bad_prep.part_path).exists());

        let _ = fs::remove_dir_all(&tmp).await;
    }

    #[tokio::test]
    async fn test_prepare_send_bytes_media_registry_and_external_url_guard() {
        let io = FileTransferIoState::default();
        let data = b"hello-chat-media-bytes";
        let prep = io
            .prepare_send_bytes("clip.webm", data, Some(16_384))
            .await
            .unwrap();
        assert_eq!(prep.filename, "clip.webm");
        assert_eq!(prep.size, data.len() as u64);

        let url = io.register_media_path(&prep.path).unwrap();
        assert!(url.starts_with("http://hypo-media.localhost/media/"));
        let id = url.rsplit('/').next().unwrap();
        assert!(io.resolve_media_path(id).is_some());
        assert_eq!(guess_mime_type(Path::new("video.mp4")), "video/mp4");
        assert_eq!(guess_mime_type(Path::new("voice.webm")), "video/webm");
        assert_eq!(guess_mime_type(Path::new("song.mp3")), "audio/mpeg");

        // Reject dangerous non-http schemes
        assert!(open_external_url("file:///C:/Windows/cmd.exe").is_err());
        assert!(open_external_url("javascript:alert(1)").is_err());

        let _ = fs::remove_file(&prep.path).await;
    }
}
