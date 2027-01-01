use super::*;
use axum::body::{Body, Bytes};
use std::io::{self, BufWriter};
use tokio::sync::{Semaphore, mpsc};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

static BATCHES: Semaphore = Semaphore::const_new(4);

// Propagate backpressure and disconnects to the synchronous ZIP writer.
struct Channel<'a>(&'a mpsc::Sender<io::Result<Bytes>>);

impl Write for Channel<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0
            .blocking_send(Ok(Bytes::copy_from_slice(bytes)))
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn stream_zip(inputs: Vec<(String, File)>, channel: Channel<'_>) -> io::Result<()> {
    let mut writer = BufWriter::with_capacity(65536, channel);
    let mut zip = ZipWriter::new_stream(&mut writer);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, mut file) in inputs {
        zip.start_file(name, options)?;
        io::copy(&mut file, &mut zip)?;
    }
    zip.finish()?;
    writer.flush()
}

pub(super) async fn download(
    app: Shared,
    uid: String,
    session: String,
    p: Value,
) -> ApiResult<Response> {
    let slot = BATCHES
        .try_acquire()
        .map_err(|_| err(429, "下载繁忙，请稍后重试"))?;
    // Open the entire selection before sending headers. Never hold the app lock while streaming.
    let inputs = tokio::task::spawn_blocking(move || {
        let ids = center::selection(&p)?;
        let app = app.lock().unwrap();
        if !app.valid_session(&uid, &session) {
            return Err(err(401, "登录已失效，请重新登录"));
        }
        let mut inputs = Vec::with_capacity(ids.len());
        let mut size = 0;
        for (i, id) in ids.into_iter().enumerate() {
            let (file, path, info) = attachment(&app, &uid, id)?;
            size += info.len();
            if size > 100 << 20 {
                return Err(err(413, "批量下载不能超过 100 MB"));
            }
            let name = safe_name(s(file, "name")).replace(':', "-");
            inputs.push((
                format!("{:03}-{name}", i + 1),
                File::open(path).map_err(io_error)?,
            ));
        }
        Ok(inputs)
    })
    .await
    .map_err(internal)??;

    let (tx, rx) = mpsc::channel(4);
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        if let Err(error) = stream_zip(inputs, Channel(&tx)) {
            let _ = tx.blocking_send(Err(error));
        }
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|chunk| (chunk, rx))
    });
    Ok((
        [
            (header::CONTENT_TYPE, "application/zip"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=MyChat.zip",
            ),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}
