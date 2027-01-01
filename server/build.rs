use std::{env, fs, path::Path};

fn embed(code: &mut String, path: &Path, url: &str) {
    let file = path
        .canonicalize()
        .unwrap_or_else(|e| panic!("{}: {e}; run npm ci first", path.display()));
    println!("cargo:rerun-if-changed={}", path.display());
    code.push_str(&format!("{url:?} => Some(include_bytes!({file:?})),\n"));
}

fn assets(code: &mut String, path: &Path, prefix: &str, flatten: bool) {
    println!("cargo:rerun-if-changed={}", path.display());
    for entry in fs::read_dir(path).unwrap() {
        let file = entry.unwrap().path();
        let name = file.file_name().unwrap().to_str().unwrap();
        let url = format!("{prefix}/{name}");
        if file.is_dir() {
            if url != "/qr" {
                assets(code, &file, if flatten { prefix } else { &url }, flatten);
            }
        } else if !flatten || name.ends_with(".js") || name.ends_with(".css") {
            embed(code, &file, &url);
        }
    }
}

fn main() {
    let mut code = String::from("fn asset(path: &str) -> Option<&'static [u8]> { match path {\n");
    assets(&mut code, Path::new("../clients/web/public"), "", false);
    assets(
        &mut code,
        Path::new("../clients/admin/public"),
        "/admin",
        false,
    );
    assets(&mut code, Path::new("../clients/web/src"), "", true);
    for (file, name) in [
        ("qrcode-generator/dist/qrcode.js", "qrcode.js"),
        ("jsqr/dist/jsQR.js", "jsQR.js"),
        ("jsqr/LICENSE", "jsQR-LICENSE.txt"),
    ] {
        embed(
            &mut code,
            &Path::new("../node_modules").join(file),
            &format!("/qr/{name}"),
        );
    }
    code.push_str("_ => None } }");
    fs::write(
        Path::new(&env::var_os("OUT_DIR").unwrap()).join("assets.rs"),
        code,
    )
    .unwrap();
}
