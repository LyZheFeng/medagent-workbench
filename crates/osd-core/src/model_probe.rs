// Discover the models a user-entered custom endpoint serves — and, where the
// server reports it, each model's context window — so the Settings form can
// offer them instead of asking for hand-typed ids (#49). Runs in Rust because
// the webview's fetch is subject to CORS, which local model servers (vLLM,
// LM Studio, llama.cpp) generally do not send headers for.

use serde::Serialize;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProbedModel {
    pub id: String,
    /// Context window in tokens, when the server reports one.
    pub context: Option<u64>,
}

/// The models found, and the base URL that served them — which differs from
/// the one entered when the probe had to append `/v1` (#159).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub base_url: String,
    pub models: Vec<ProbedModel>,
}

pub fn probe_endpoint_models(
    base_url: &str,
    api_key: Option<&str>,
    kind: &str,
) -> Result<ProbeResult, String> {
    probe(base_url, api_key, kind)
}

fn probe(base_url: &str, api_key: Option<&str>, kind: &str) -> Result<ProbeResult, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("Base URL is empty".into());
    }
    // Ollama's native API is the only common local server that reports each
    // model's context length, so try it first. Its OpenAI-compatible base is
    // `…:11434/v1`; the native API lives at the root.
    if let Some(models) = probe_ollama(base.trim_end_matches("/v1")) {
        return Ok(ProbeResult { base_url: base.into(), models });
    }
    let list = |base: &str| match kind {
        "anthropic" => probe_anthropic(base, api_key),
        _ => probe_openai(base, api_key),
    };
    match list(base) {
        Ok(models) => Ok(ProbeResult { base_url: base.into(), models }),
        // Relay gateways (new-api / one-api, e.g. RunAPI) serve their web
        // console at the root, so `{root}/models` answers 200 with an HTML
        // page; the API lives under /v1. Retry there and hand the corrected
        // base back, so the saved endpoint works for chat too (#159).
        Err(e) if !base.ends_with("/v1") => {
            let v1 = format!("{base}/v1");
            list(&v1)
                .map(|models| ProbeResult { base_url: v1, models })
                .map_err(|_| e)
        }
        Err(e) => Err(e),
    }
}

/// A client for `target`. A server on this machine (Ollama, LM Studio, vLLM)
/// is reached directly: an app started from a terminal inherits HTTP(S)_PROXY,
/// and a proxy cannot reach the user's loopback. Anything else keeps the
/// proxy, which a remote endpoint may need.
fn client(target: &str) -> Result<reqwest::blocking::Client, String> {
    let mut builder = reqwest::blocking::Client::builder()
        .user_agent("Open Science Desktop model probe")
        .timeout(Duration::from_secs(5));
    if is_loopback(target) {
        builder = builder.no_proxy();
    }
    builder.build().map_err(|e| format!("could not create HTTP client: {e}"))
}

fn is_loopback(target: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(target) else { return false };
    let host = url.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']');
    host.eq_ignore_ascii_case("localhost")
        || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Ollama native API: GET /api/tags lists models, POST /api/show reports
/// `model_info["<arch>.context_length"]`. Returns None when this is not an
/// Ollama server (any transport/HTTP/parse failure on /api/tags).
fn probe_ollama(root: &str) -> Option<Vec<ProbedModel>> {
    let client = client(root).ok()?;
    let body = client
        .get(format!("{root}/api/tags"))
        .send()
        .and_then(|r| r.error_for_status())
        .ok()?
        .text()
        .ok()?;
    let names = parse_ollama_tags(&body)?;
    let models = names
        .into_iter()
        .map(|name| {
            // Context length is best-effort per model — a failed /api/show
            // still lists the model, it just falls back to the app default.
            let context = client
                .post(format!("{root}/api/show"))
                .header("content-type", "application/json")
                .body(serde_json::json!({ "model": name }).to_string())
                .send()
                .and_then(|r| r.error_for_status())
                .ok()
                .and_then(|r| r.text().ok())
                .and_then(|body| parse_ollama_show_context(&body));
            ProbedModel { id: name, context }
        })
        .collect();
    Some(models)
}

fn parse_ollama_tags(body: &str) -> Option<Vec<String>> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let models = v.get("models")?.as_array()?;
    Some(
        models
            .iter()
            .filter_map(|m| m.get("name")?.as_str().map(String::from))
            .collect(),
    )
}

fn parse_ollama_show_context(body: &str) -> Option<u64> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let info = v.get("model_info")?.as_object()?;
    info.iter()
        .find(|(k, _)| k.ends_with(".context_length"))
        .and_then(|(_, v)| v.as_u64())
}

/// OpenAI-compatible: GET /models. Context length is non-standard but several
/// servers report it (vLLM `max_model_len`, OpenRouter `context_length`,
/// LM Studio `max_context_length`).
fn probe_openai(base: &str, api_key: Option<&str>) -> Result<Vec<ProbedModel>, String> {
    let mut req = client(base)?.get(format!("{base}/models"));
    if let Some(key) = api_key.filter(|k| !k.is_empty()) {
        req = req.bearer_auth(key);
    }
    let body = req
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("could not list models: {e}"))?
        .text()
        .map_err(|e| format!("could not read the model list: {e}"))?;
    parse_openai_models(&body)
}

fn parse_openai_models(body: &str) -> Result<Vec<ProbedModel>, String> {
    let v: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("model list was not JSON: {e}"))?;
    // Standard shape is {data: [...]}; some servers return a bare array.
    let list = v
        .get("data")
        .and_then(|d| d.as_array())
        .or_else(|| v.as_array())
        .ok_or("model list had no data array")?;
    let models: Vec<ProbedModel> = list
        .iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?.to_string();
            let context = ["context_length", "max_model_len", "max_context_length"]
                .iter()
                .find_map(|k| m.get(*k).and_then(|v| v.as_u64()));
            Some(ProbedModel { id, context })
        })
        .collect();
    if models.is_empty() {
        return Err("the endpoint listed no models".into());
    }
    Ok(models)
}

/// Anthropic-compatible: GET /models with x-api-key. No context info.
fn probe_anthropic(base: &str, api_key: Option<&str>) -> Result<Vec<ProbedModel>, String> {
    let mut req = client(base)?
        .get(format!("{base}/models"))
        .header("anthropic-version", "2023-06-01");
    if let Some(key) = api_key.filter(|k| !k.is_empty()) {
        req = req.header("x-api-key", key);
    }
    let body = req
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("could not list models: {e}"))?
        .text()
        .map_err(|e| format!("could not read the model list: {e}"))?;
    parse_openai_models(&body)
}

/// Capabilities of a medical imaging service, as the settings card needs them.
/// Probed from Rust because the webview's `fetch` is subject to CORS, which the
/// service does not opt into (same reason as the model probe above).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MedicalCapabilities {
    /// Classifier name from `/api/v1/models`, when the service reports one.
    pub model: Option<String>,
    /// Number of labels in `/api/v1/capabilities`.
    pub classes: usize,
    /// Whether the per-class thresholds were calibrated against a real set.
    pub calibrated: bool,
    pub limitations: Vec<String>,
    pub disclaimer: String,
}

/// An address the tool could actually call. Rejects anything that is not HTTP(S)
/// so a typo cannot become a `file://` read when the service is probed.
pub fn probe_medical_service(base_url: &str) -> Result<MedicalCapabilities, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("Service address is empty".into());
    }
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return Err("Service address must start with http:// or https://".into());
    }
    let client = client(base)?;
    let caps_body = client
        .get(format!("{base}/api/v1/capabilities"))
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("could not reach {base}: {e}"))?
        .text()
        .map_err(|e| format!("could not read the answer from {base}: {e}"))?;
    let caps: serde_json::Value = serde_json::from_str(&caps_body).map_err(|e| {
        format!("{base} did not answer with the medical service contract: {e}")
    })?;

    // The contract's anchor: a label list. Anything else (a chat endpoint, a
    // web page, a different service on the port) is refused rather than shown
    // as "connected".
    let Some(labels) = caps.get("labels").and_then(|l| l.as_array()) else {
        return Err(format!(
            "{base} answers, but not with the medical imaging contract (no `labels` in /api/v1/capabilities)"
        ));
    };

    // The model name is informational — a service that omits /models still works.
    let model = client
        .get(format!("{base}/api/v1/models"))
        .send()
        .ok()
        .and_then(|r| r.error_for_status().ok())
        .and_then(|r| r.text().ok())
        .and_then(|body| serde_json::from_str::<serde_json::Value>(&body).ok())
        .and_then(|v| {
            v.get("classifier")?
                .get("name")?
                .as_str()
                .map(str::to_string)
        });

    Ok(MedicalCapabilities {
        model,
        classes: labels.len(),
        calibrated: caps
            .get("thresholds")
            .and_then(|t| t.get("calibrated"))
            .and_then(|c| c.as_bool())
            .unwrap_or(false),
        limitations: caps
            .get("limitations")
            .and_then(|l| l.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
            .unwrap_or_default(),
        disclaimer: caps
            .get("disclaimer")
            .and_then(|d| d.as_str())
            .unwrap_or("")
            .to_string(),
    })
}

/// Capabilities of the chest-CT nodule service, as its settings card shows them.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CtCapabilities {
    /// Task name from `/api/v1/capabilities` (`lung_nodule_detection`).
    pub task: String,
    /// Input formats the service accepts (`dicom_zip`, `nifti`).
    pub input_formats: Vec<String>,
    pub limitations: Vec<String>,
    pub disclaimer: String,
    /// Whether `/api/v1/health` reports the weights are loaded.
    pub ready: bool,
}

/// Probe the chest-CT nodule service. The contract's anchor is `modality ==
/// "chest_ct"` plus a task name, so a chat endpoint on the same port, or the
/// chest X-ray service, is refused rather than shown as "connected".
pub fn probe_ct_service(base_url: &str) -> Result<CtCapabilities, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("Service address is empty".into());
    }
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return Err("Service address must start with http:// or https://".into());
    }
    let client = client(base)?;
    let caps_body = client
        .get(format!("{base}/api/v1/capabilities"))
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("could not reach {base}: {e}"))?
        .text()
        .map_err(|e| format!("could not read the answer from {base}: {e}"))?;
    let caps: serde_json::Value = serde_json::from_str(&caps_body).map_err(|e| {
        format!("{base} did not answer with the CT service contract: {e}")
    })?;

    if caps.get("modality").and_then(|m| m.as_str()) != Some("chest_ct") {
        return Err(format!(
            "{base} answers, but not with the chest-CT contract (no `modality: chest_ct` in /api/v1/capabilities)"
        ));
    }
    let task = caps
        .get("task")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string();

    let ready = client
        .get(format!("{base}/api/v1/health"))
        .send()
        .ok()
        .and_then(|r| r.error_for_status().ok())
        .and_then(|r| r.text().ok())
        .and_then(|body| serde_json::from_str::<serde_json::Value>(&body).ok())
        .and_then(|v| v.get("model_ready").and_then(|m| m.as_bool()))
        .unwrap_or(false);

    Ok(CtCapabilities {
        task,
        input_formats: caps
            .get("input_formats")
            .and_then(|i| i.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
            .unwrap_or_default(),
        limitations: caps
            .get("limitations")
            .and_then(|l| l.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
            .unwrap_or_default(),
        disclaimer: caps
            .get("disclaimer")
            .and_then(|d| d.as_str())
            .unwrap_or("")
            .to_string(),
        ready,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_this_machine_skips_the_proxy() {
        for local in ["http://localhost:11434", "http://127.0.0.1:1234/v1", "http://[::1]:8000"] {
            assert!(super::is_loopback(local), "{local}");
        }
        for remote in ["https://api.deepseek.com", "http://192.168.1.5:11434", "not a url"] {
            assert!(!super::is_loopback(remote), "{remote}");
        }
    }

    use super::*;

    #[test]
    fn ollama_tags_lists_model_names() {
        let body = r#"{"models":[{"name":"nemotron:latest","size":1},{"name":"qwen3:8b"}]}"#;
        assert_eq!(
            parse_ollama_tags(body),
            Some(vec!["nemotron:latest".to_string(), "qwen3:8b".to_string()])
        );
    }

    #[test]
    fn ollama_show_finds_arch_scoped_context_length() {
        let body = r#"{"model_info":{"general.architecture":"llama","llama.context_length":131072,"llama.embedding_length":4096}}"#;
        assert_eq!(parse_ollama_show_context(body), Some(131072));
    }

    #[test]
    fn ollama_show_without_context_is_none() {
        assert_eq!(parse_ollama_show_context(r#"{"model_info":{}}"#), None);
        assert_eq!(parse_ollama_show_context("not json"), None);
    }

    #[test]
    fn openai_models_with_vllm_and_openrouter_fields() {
        let body = r#"{"data":[
            {"id":"meta-llama/Llama-3.1-8B","object":"model","max_model_len":32768},
            {"id":"nvidia/nemotron","context_length":131072},
            {"id":"plain-model"}
        ]}"#;
        let models = parse_openai_models(body).unwrap();
        assert_eq!(models[0].context, Some(32768));
        assert_eq!(models[1].context, Some(131072));
        assert_eq!(models[2], ProbedModel { id: "plain-model".into(), context: None });
    }

    #[test]
    fn openai_models_bare_array_and_empty() {
        let models = parse_openai_models(r#"[{"id":"m1"}]"#).unwrap();
        assert_eq!(models[0].id, "m1");
        assert!(parse_openai_models(r#"{"data":[]}"#).is_err());
        assert!(parse_openai_models("nope").is_err());
    }

    /// Minimal one-thread HTTP responder: routes a request path prefix to a
    /// canned JSON body (anything else 404s), so probe() runs over real HTTP.
    fn serve(routes: Vec<(&'static str, String)>) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            // Serve enough requests for a probe run, then stop.
            for _ in 0..16 {
                let Ok((mut stream, _)) = listener.accept() else { return };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req.split_whitespace().nth(1).unwrap_or("").to_string();
                let body = routes
                    .iter()
                    .find(|(p, _)| path.starts_with(p))
                    .map(|(_, b)| b.clone());
                let resp = match body {
                    Some(b) => format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{b}",
                        b.len()
                    ),
                    None => "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".to_string(),
                };
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        (base, handle)
    }

    #[test]
    fn probe_prefers_ollama_native_and_reports_context() {
        let (base, _h) = serve(vec![
            (
                "/api/tags",
                r#"{"models":[{"name":"nemotron:latest"}]}"#.to_string(),
            ),
            (
                "/api/show",
                r#"{"model_info":{"llama.context_length":131072}}"#.to_string(),
            ),
        ]);
        // The form's Ollama base URL ends in /v1; the native API must be found
        // at the root anyway.
        let models = probe(&format!("{base}/v1"), None, "openai").unwrap().models;
        assert_eq!(
            models,
            vec![ProbedModel { id: "nemotron:latest".into(), context: Some(131072) }]
        );
    }

    #[test]
    fn probe_falls_back_to_openai_models_when_not_ollama() {
        let (base, _h) = serve(vec![(
            "/v1/models",
            r#"{"data":[{"id":"vllm-model","max_model_len":32768}]}"#.to_string(),
        )]);
        let result = probe(&format!("{base}/v1"), Some("sk-test"), "openai").unwrap();
        assert_eq!(result.base_url, format!("{base}/v1"));
        assert_eq!(result.models, vec![ProbedModel { id: "vllm-model".into(), context: Some(32768) }]);
    }

    #[test]
    fn probe_appends_v1_when_root_serves_a_web_page() {
        // RunAPI-style relay: the root /models is the console's HTML page.
        let (base, _h) = serve(vec![
            ("/v1/models", r#"{"data":[{"id":"gpt-5"}]}"#.to_string()),
            ("/models", "<!doctype html><html></html>".to_string()),
        ]);
        let result = probe(&base, Some("sk-test"), "openai").unwrap();
        assert_eq!(result.base_url, format!("{base}/v1"));
        assert_eq!(result.models[0].id, "gpt-5");
    }

    #[test]
    fn probe_reports_the_original_error_when_v1_also_fails() {
        let (base, _h) = serve(vec![("/models", "<!doctype html>".to_string())]);
        let err = probe(&base, None, "openai").unwrap_err();
        assert!(err.starts_with("model list was not JSON"), "{err}");
    }

    #[test]
    fn a_medical_service_probe_reads_classes_and_limits() {
        let (base, _h) = serve(vec![
            (
                "/api/v1/capabilities",
                serde_json::json!({
                    "supported": ["chest_xray_frontal"],
                    "labels": [{"label": "Atelectasis"}, {"label": "Effusion"}],
                    "thresholds": {"calibrated": true},
                    "limitations": ["仅支持正位胸片"],
                    "disclaimer": "仅供科研参考"
                })
                .to_string(),
            ),
            (
                "/api/v1/models",
                serde_json::json!({"classifier": {"name": "torchxrayvision-resnet50"}}).to_string(),
            ),
        ]);
        let caps = probe_medical_service(&format!("{base}/")).unwrap();
        assert_eq!(caps.classes, 2);
        assert!(caps.calibrated);
        assert_eq!(caps.model.as_deref(), Some("torchxrayvision-resnet50"));
        assert_eq!(caps.limitations, vec!["仅支持正位胸片"]);
        assert_eq!(caps.disclaimer, "仅供科研参考");
    }

    #[test]
    fn a_service_without_the_contract_is_refused() {
        // The port answers (a proxy page, another API) — but not as a medical
        // service, so the card must not claim it is connected.
        let (base, _h) = serve(vec![("/api/v1/capabilities", r#"{"status":"ok"}"#.to_string())]);
        let err = probe_medical_service(&base).unwrap_err();
        assert!(err.contains("no `labels`"), "{err}");
    }

    #[test]
    fn a_medical_service_probe_refuses_non_http_addresses() {
        assert!(probe_medical_service("").is_err());
        assert!(probe_medical_service("file:///etc/passwd").is_err());
    }

    #[test]
    fn a_ct_service_probe_reads_task_inputs_and_health() {
        let (base, _h) = serve(vec![
            (
                "/api/v1/capabilities",
                serde_json::json!({
                    "modality": "chest_ct",
                    "task": "lung_nodule_detection",
                    "input_formats": ["dicom_zip", "nifti"],
                    "limitations": ["仅支持胸部 CT"],
                    "disclaimer": "仅供科研参考"
                })
                .to_string(),
            ),
            (
                "/api/v1/health",
                serde_json::json!({"status": "ok", "model_ready": true}).to_string(),
            ),
        ]);
        let caps = probe_ct_service(&format!("{base}/")).unwrap();
        assert_eq!(caps.task, "lung_nodule_detection");
        assert_eq!(caps.input_formats, vec!["dicom_zip", "nifti"]);
        assert!(caps.ready);
        assert_eq!(caps.limitations, vec!["仅支持胸部 CT"]);
    }

    #[test]
    fn the_chest_xray_service_is_not_mistaken_for_the_ct_service() {
        // Same port shape, different modality: the CT card must refuse it.
        let (base, _h) = serve(vec![(
            "/api/v1/capabilities",
            serde_json::json!({"labels": [{"label": "Effusion"}]}).to_string(),
        )]);
        let err = probe_ct_service(&base).unwrap_err();
        assert!(err.contains("no `modality: chest_ct`"), "{err}");
    }
}

