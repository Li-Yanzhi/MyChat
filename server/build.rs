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
    let modules = Path::new("../node_modules");
    for (file, name) in [
        ("livekit-client/dist/livekit-client.esm.mjs", "client.js"),
        ("@mediapipe/tasks-vision/vision_bundle.mjs", "vision.js"),
        ("livekit-client/LICENSE", "Apache-2.0.txt"),
    ] {
        embed(&mut code, &modules.join(file), &format!("/sfu/{name}"));
    }
    assets(
        &mut code,
        &modules.join("@mediapipe/tasks-vision/wasm"),
        "/sfu/wasm",
        false,
    );
    // Resolve the processor's two bare ESM imports without a runtime CDN or inline import map.
    let processors = modules.join("@livekit/track-processors/dist/index.mjs");
    println!("cargo:rerun-if-changed={}", processors.display());
    let source = fs::read_to_string(processors)
        .unwrap()
        .replacen(
            "// src/logger.ts",
            "// MyChat: changed imports to local ESM paths.",
            1,
        )
        .replace("from \"livekit-client\"", "from \"./client.js\"")
        .replace("from \"@mediapipe/tasks-vision\"", "from \"./vision.js\"");
    let generated = Path::new(&env::var_os("OUT_DIR").unwrap()).join("processors.js");
    fs::write(&generated, source).unwrap();
    code.push_str(&format!(
        "\"/sfu/processors.js\" => Some(include_bytes!({generated:?})),\n"
    ));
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
