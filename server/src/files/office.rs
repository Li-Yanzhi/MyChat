use super::*;
use quick_xml::{Reader, escape::resolve_xml_entity, events::Event};
use zip::ZipArchive;

const MAX_TEXT: usize = 100_000;
const MAX_PARTS: usize = 2048;
const MAX_XML: u64 = 8 << 20;

fn invalid() -> ApiError {
    err(422, "无法预览此文档，请下载后使用 Office 打开")
}

fn too_large() -> ApiError {
    err(413, "文档过大或层级过多，请下载查看")
}

#[derive(Default)]
struct Preview {
    text: String,
    chars: usize,
    shared: Vec<String>,
}

impl Preview {
    fn push(&mut self, value: &str) {
        for ch in value.chars().take(MAX_TEXT - self.chars) {
            self.text.push(ch);
            self.chars += 1;
        }
    }

    fn extract(&mut self, xml: &str, table: bool) -> ApiResult<()> {
        let mut reader = Reader::from_str(xml);
        reader.config_mut().expand_empty_elements = true;
        let (mut depth, mut value, mut lookup) = (0usize, false, false);
        loop {
            match reader.read_event().map_err(|_| invalid())? {
                Event::Start(el) => {
                    depth += 1;
                    if depth > 64 {
                        return Err(too_large());
                    }
                    let tag = el.local_name().into_inner();
                    match tag {
                        "c" if !table => {
                            lookup = el
                                .try_get_attribute("t")
                                .map_err(|_| invalid())?
                                .is_some_and(|attr| attr.value == "s");
                        }
                        "si" if table => {
                            if depth != 2 || self.shared.len() >= MAX_TEXT {
                                return Err(too_large());
                            }
                            self.text.clear();
                            self.chars = 0;
                        }
                        "br" => self.push("\n"),
                        "tab" => self.push("\t"),
                        _ => {}
                    }
                    value = matches!(tag, "t" | "v");
                }
                Event::End(el) => {
                    depth = depth.checked_sub(1).ok_or_else(invalid)?;
                    value = false;
                    match el.local_name().as_ref() {
                        "p" | "row" => self.push("\n"),
                        "c" => {
                            lookup = false;
                            self.push("\t");
                        }
                        "si" if table => {
                            self.shared.push(std::mem::take(&mut self.text));
                            self.chars = 0;
                        }
                        _ => {}
                    }
                }
                Event::Text(content) if value => {
                    if lookup {
                        let index = content.trim().parse::<usize>().map_err(|_| invalid())?;
                        let text = self.shared.get(index).ok_or_else(invalid)?;
                        for ch in text.chars().take(MAX_TEXT - self.chars) {
                            self.text.push(ch);
                            self.chars += 1;
                        }
                    } else {
                        self.push(&content);
                    }
                }
                Event::CData(content) if value => self.push(&content),
                Event::GeneralRef(entity) if value => {
                    if let Some(ch) = entity.resolve_char_ref().map_err(|_| invalid())? {
                        self.push(ch.encode_utf8(&mut [0; 4]));
                    } else {
                        self.push(resolve_xml_entity(&entity).ok_or_else(invalid)?);
                    }
                }
                Event::DocType(_) => return Err(invalid()),
                Event::Eof if depth != 0 => return Err(invalid()),
                Event::Eof => break,
                _ => {}
            }
            if self.chars == MAX_TEXT {
                if table {
                    return Err(too_large());
                }
                break;
            }
        }
        Ok(())
    }
}

// Limit actual decompressed bytes as well as the sizes advertised by the archive.
fn read_part(zip: &mut ZipArchive<File>, name: &str, remaining: &mut u64) -> ApiResult<String> {
    let part = zip.by_name(name).map_err(|_| invalid())?;
    let size = part.size();
    if size > *remaining {
        return Err(too_large());
    }
    let mut xml = String::new();
    part.take(size + 1)
        .read_to_string(&mut xml)
        .map_err(|_| invalid())?;
    if xml.len() as u64 != size || size == 0 {
        return Err(invalid());
    }
    *remaining -= size;
    Ok(xml)
}

// Only read known text parts. Never extract files or resolve Office relationships.
pub(super) fn preview(file: File, name: &str, language: &str) -> ApiResult<String> {
    let (sheet, slide, truncated) = match language {
        "en" => (
            "Sheet",
            "Slide",
            "\n…Download the file to read the full text.",
        ),
        _ => ("工作表", "幻灯片", "\n…仅展示部分文字，请下载查看全文"),
    };
    let extension = name
        .rsplit_once('.')
        .map(|(_, ext)| ext)
        .unwrap_or_default();
    if !matches!(extension, "docx" | "xlsx" | "pptx") {
        return Err(err(415, "仅支持 PDF、DOCX、PPTX 和 XLSX 预览"));
    }
    let mut zip = ZipArchive::new(file).map_err(|_| invalid())?;
    if zip.len() > MAX_PARTS {
        return Err(too_large());
    }
    let mut remaining = MAX_XML;
    let mut output = Preview::default();
    if extension == "docx" {
        output.extract(
            &read_part(&mut zip, "word/document.xml", &mut remaining)?,
            false,
        )?;
    } else {
        let (prefix, title) = if extension == "xlsx" {
            let table = "xl/sharedStrings.xml";
            if zip.index_for_name(table).is_some() {
                output.extract(&read_part(&mut zip, table, &mut remaining)?, true)?;
            }
            ("xl/worksheets/sheet", sheet)
        } else {
            ("ppt/slides/slide", slide)
        };
        let mut parts = vec![];
        for name in zip.file_names() {
            let name = name.map_err(|_| invalid())?;
            if let Some(suffix) = name
                .strip_prefix(prefix)
                .and_then(|n| n.strip_suffix(".xml"))
                && suffix.bytes().all(|b| b.is_ascii_digit())
                && let Ok(index) = suffix.parse::<u32>()
            {
                parts.push((index, name.into_owned()));
            }
        }
        parts.sort_unstable();
        for (index, name) in parts {
            if output.chars == MAX_TEXT {
                break;
            }
            output.push(&format!("{title} {index}\n"));
            output.extract(&read_part(&mut zip, &name, &mut remaining)?, false)?;
            output.push("\n");
        }
    }
    if output.text.is_empty() {
        return Err(err(422, "没有可预览的文字"));
    }
    if output.chars == MAX_TEXT {
        output.text.push_str(truncated);
    }
    Ok(output.text)
}
