// One scheduler per interactive login worker. Only normalized window metadata
// crosses this boundary. No raw desktop image, credentials or stderr payload.
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};

type Reply = Result<Value, &'static str>;
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX: u64 = 2 * 1024 * 1024;

fn choose(a: &Value) -> Reply {
    let query = a["query"].as_str().filter(|v| !v.is_empty()).ok_or("window_required")?;
    let rows = a["rows"].as_array().ok_or("invalid_candidates")?;
    let mut best = 0;
    let mut indices = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let title = row["title"].as_str().ok_or("invalid_title")?;
        let app = row["app"].as_str().ok_or("invalid_app")?;
        let rank = if title == query { 3 }
            else if app.trim_end_matches(".exe") == query.trim_end_matches(".exe") { 2 }
            else if title.contains(query) { 1 }
            else { continue };
        if rank > best {
            indices.clear();
            best = rank;
        }
        if rank == best { indices.push(index); }
    }
    Ok(json!({"indices":indices, "engine":"rust", "version":VERSION}))
}

#[derive(Default)]
struct Scheduler {
    opened: bool,
    mode: String,
    consumed: std::collections::HashSet<String>,
}
impl Scheduler {
    fn dispatch(&mut self, a: &Value) -> Reply {
        let id = a["operationId"].as_str()
            .filter(|s| !s.trim().is_empty() && s.chars().count()<=256)
            .ok_or("missing_operation_id")?;
        let (command, route) = match a["op"].as_str() {
            Some("set") => ("set_value","background"),
            Some("invoke"|"select") => ("click","background"),
            Some("activate") => ("bring_to_front","foreground"),
            Some("key"|"keys") if a["chord"]==true => ("hotkey","foreground"),
            Some("key"|"keys") => ("press_key","foreground"),
            Some("type") => ("type_text","foreground"),
            Some("click"|"doubleClick") => ("click","foreground"),
            Some("drag") => ("drag","foreground"),
            Some("scroll") => ("scroll","foreground"),
            _ => return Err("unsupported_operation")
        };
        if self.mode=="view" { return Err("view_only"); }
        if route=="foreground" && self.mode!="control" { return Err("foreground_denied"); }
        if a["delivery"]!=route { return Err("route_mismatch"); }
        if self.consumed.len()>=65536 { return Err("session_limit"); }
        if !self.consumed.insert(id.to_string()) { return Err("operation_consumed"); }
        Ok(json!({"engine":"rust","version":VERSION,"command":command,"route":route}))
    }
    fn handle(&mut self, msg: &Value) -> Reply {
        match msg["name"].as_str() {
            Some("open") if !self.opened => {
                self.mode = match msg["args"]["mode"].as_str() {
                    Some(s @ ("view"|"background"|"control")) => s.to_string(),
                    _ => return Err("invalid_mode")
                };
                self.opened = true;
                Ok(json!({"version":VERSION,"protocol":1,"engine":"rust"}))
            }
            Some("dispatch") if self.opened => self.dispatch(&msg["args"]),
            Some("select") if self.opened => choose(&msg["args"]),
            _ => Err("unsupported_operation")
        }
    }
}
fn main() -> io::Result<()> {
    let mut scheduler = Scheduler::default();
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        let n = input.by_ref().take(MAX + 1).read_until(b'\n', &mut buffer)?;
        if n == 0 || n as u64 > MAX || buffer.last()!=Some(&b'\n') { break; }
        let msg: Value = match serde_json::from_slice(&buffer) { Ok(m)=>m,Err(_)=>break };
        let Some(id) = msg["id"].as_u64() else { break };
        let response = match scheduler.handle(&msg) {
            Ok(result) => json!({"id":id,"result":result}),
            Err(reason) => json!({"id":id,"error":reason})
        };
        serde_json::to_writer(&mut output,&response)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}
