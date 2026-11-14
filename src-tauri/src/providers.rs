use crate::{metrics::GenerateChunk, ollama};
use serde::Deserialize;
#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    #[default]
    Ollama,
    Llamacpp,
}
impl Provider {
    pub fn route(self) -> &'static str {
        if self == Self::Ollama {
            "api/generate"
        } else {
            "completion"
        }
    }
    pub fn request(self, model: &str, prompt: &str) -> serde_json::Value {
        if self == Self::Ollama {
            serde_json::json!({"model":model,"prompt":prompt,"stream":true,"options":{"num_predict":512}})
        } else {
            serde_json::json!({"model":model,"prompt":prompt,"stream":true,"n_predict":512})
        }
    }
}
#[derive(Clone, Default, Deserialize)]
pub struct WorkloadOptions {
    pub output_tokens: u32,
    pub context_length: Option<u32>,
}
impl WorkloadOptions {
    pub fn validate(&self, provider: Provider) -> Result<(), String> {
        if !(1..=4096).contains(&self.output_tokens) {
            return Err("Output tokens must be 1–4096".into());
        }
        if let Some(context) = self.context_length {
            if provider != Provider::Ollama {
                return Err("Context length is configured at llama.cpp server startup".into());
            }
            if !(256..=131072).contains(&context) {
                return Err("Context length must be 256–131072".into());
            }
        }
        Ok(())
    }
    pub fn request(&self, provider: Provider, model: &str, prompt: &str) -> serde_json::Value {
        let mut v = provider.request(model, prompt);
        if provider == Provider::Ollama {
            v["options"]["num_predict"] = self.output_tokens.into();
            v["options"]["seed"] = 42.into();
            v["options"]["temperature"] = 0.into();
            if let Some(n) = self.context_length {
                v["options"]["num_ctx"] = n.into();
            }
        } else {
            v["n_predict"] = self.output_tokens.into();
            v["seed"] = 42.into();
            v["temperature"] = 0.into();
            v["cache_prompt"] = false.into();
        }
        v
    }
}
pub async fn status(client: &reqwest::Client, base: &url::Url) -> ollama::Status {
    let result: Result<Vec<ollama::Model>, String> = async {
        let _: serde_json::Value = ollama::get_json(client, base, "health").await?;
        let models: serde_json::Value = ollama::get_json(client, base, "v1/models").await?;
        Ok(models["data"]
            .as_array()
            .ok_or("Missing model list")?
            .iter()
            .filter_map(|m| m["id"].as_str())
            .map(|id| ollama::Model {
                name: id.into(),
                size: None,
                size_vram: None,
                details: Default::default(),
                expires_at: None,
            })
            .collect())
    }
    .await;
    match result {Ok(models)=>ollama::Status{connected:true,version:None,installed:models.clone(),loaded:models,error:None,warnings:vec!["llama.cpp /completion uses the server's loaded model and raw prompt; load and total-request durations are unavailable.".into()]},Err(e)=>ollama::Status{connected:false,version:None,installed:vec![],loaded:vec![],error:Some(e),warnings:vec![]}}
}
/// Architecture fields the backend itself reports. Anything it does not
/// expose stays `None`; nothing is derived from the model name.
#[derive(Debug, Default, serde::Serialize, PartialEq)]
pub struct Architecture {
    pub architecture: Option<String>,
    pub layers: Option<u64>,
    pub heads: Option<u64>,
    pub kv_heads: Option<u64>,
    pub embedding_length: Option<u64>,
    pub key_length: Option<u64>,
    pub context_length: Option<u64>,
    pub source: String,
    pub notes: Vec<String>,
}
pub fn ollama_architecture(show: &serde_json::Value) -> Architecture {
    let info = &show["model_info"];
    let arch = info["general.architecture"].as_str().map(str::to_owned);
    let field = |suffix: &str| {
        arch.as_ref()
            .and_then(|a| info[format!("{a}.{suffix}")].as_u64())
    };
    let mut notes = vec![];
    if info.is_null() {
        notes.push("The backend returned no model_info metadata.".to_owned());
    }
    if let Some(a) = &arch {
        if info[format!("{a}.attention.head_count")].is_array() {
            notes.push(
                "Head counts vary per layer in this model; a single value is not reported."
                    .to_owned(),
            );
        }
    }
    Architecture {
        layers: field("block_count"),
        heads: field("attention.head_count"),
        kv_heads: field("attention.head_count_kv"),
        embedding_length: field("embedding_length"),
        key_length: field("attention.key_length"),
        context_length: field("context_length"),
        architecture: arch,
        source: "Ollama /api/show model_info (GGUF metadata)".into(),
        notes,
    }
}
pub async fn architecture(
    client: &reqwest::Client,
    base: &url::Url,
    provider: Provider,
    model: &str,
) -> Result<Architecture, String> {
    if provider == Provider::Ollama {
        let show: serde_json::Value = client
            .post(base.join("api/show").map_err(|e| e.to_string())?)
            .timeout(std::time::Duration::from_secs(10))
            .json(&serde_json::json!({ "model": model }))
            .send()
            .await
            .map_err(|e| e.to_string())?
            .error_for_status()
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| format!("Invalid Ollama response: {e}"))?;
        return Ok(ollama_architecture(&show));
    }
    let props: serde_json::Value = ollama::get_json(client, base, "props").await?;
    let models: serde_json::Value = ollama::get_json(client, base, "v1/models")
        .await
        .unwrap_or_default();
    let meta = &models["data"][0]["meta"];
    Ok(Architecture {
        embedding_length: meta["n_embd"].as_u64(),
        context_length: props["default_generation_settings"]["n_ctx"]
            .as_u64()
            .or_else(|| meta["n_ctx_train"].as_u64()),
        source: "llama.cpp server /props and /v1/models".into(),
        notes: vec![
            "The llama.cpp server API does not report layer or attention-head counts; enter them manually."
                .into(),
        ],
        ..Default::default()
    })
}
pub fn parse(line: &[u8]) -> Result<Option<GenerateChunk>, String> {
    let text = std::str::from_utf8(line).map_err(|e| e.to_string())?.trim();
    if text.is_empty() || text.starts_with(':') || text == "data: [DONE]" {
        return Ok(None);
    }
    let text = text.strip_prefix("data:").unwrap_or(text).trim();
    let v: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    if v.get("content").is_some() || v.get("stop").is_some() {
        if let Some(e) = v.get("error") {
            return Err(e.to_string());
        }
        let t = &v["timings"];
        let ns = |key: &str| {
            t[key]
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0 && *n < u64::MAX as f64 / 1e6)
                .map(|n| (n * 1e6) as u64)
        };
        Ok(Some(GenerateChunk {
            response: v["content"].as_str().unwrap_or("").into(),
            done: v["stop"].as_bool().unwrap_or(false),
            eval_count: t["predicted_n"].as_u64(),
            eval_duration: ns("predicted_ms"),
            prompt_eval_count: t["prompt_n"].as_u64(),
            prompt_eval_duration: ns("prompt_ms"),
            ..Default::default()
        }))
    } else {
        serde_json::from_value(v)
            .map(Some)
            .map_err(|e| e.to_string())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workload_options_validate_provider_settings() {
        let options = WorkloadOptions {
            output_tokens: 64,
            context_length: Some(4096),
        };
        assert!(options.validate(Provider::Ollama).is_ok());
        assert!(options.validate(Provider::Llamacpp).is_err());
        assert_eq!(
            options.request(Provider::Ollama, "m", "p")["options"]["num_ctx"],
            4096
        );
        assert_eq!(
            options.request(Provider::Ollama, "m", "p")["options"]["num_predict"],
            64
        );
        assert!(WorkloadOptions {
            output_tokens: 0,
            context_length: None
        }
        .validate(Provider::Ollama)
        .is_err());
    }
    #[test]
    fn architecture_uses_only_reported_metadata() {
        let show = serde_json::json!({"model_info":{"general.architecture":"llama","llama.block_count":32,"llama.attention.head_count":32,"llama.attention.head_count_kv":8,"llama.embedding_length":4096,"llama.context_length":8192}});
        let a = ollama_architecture(&show);
        assert_eq!(
            (a.layers, a.heads, a.kv_heads),
            (Some(32), Some(32), Some(8))
        );
        assert_eq!(a.embedding_length, Some(4096));
        assert_eq!(a.key_length, None);
        let none = ollama_architecture(&serde_json::json!({"details":{"family":"llama"}}));
        assert_eq!(none.layers, None);
        assert!(!none.notes.is_empty());
        let varied = ollama_architecture(
            &serde_json::json!({"model_info":{"general.architecture":"x","x.attention.head_count":[4,8]}}),
        );
        assert_eq!(varied.heads, None);
        assert!(!varied.notes.is_empty());
    }
    #[test]
    fn normalizes_ms_without_inventing_total() {
        let c=parse(br#"data: {"content":"ok","stop":true,"timings":{"predicted_n":2,"predicted_ms":500.5}}"#).unwrap().unwrap();
        assert_eq!(c.eval_duration, Some(500500000));
        assert_eq!(c.total_duration, None);
        assert!(c.done);
    }
    #[test]
    fn supports_ollama_and_sse_keepalive() {
        assert!(parse(b": ping").unwrap().is_none());
        assert!(parse(b"data: [DONE]").unwrap().is_none());
        assert_eq!(
            parse(br#"{"response":"a","done":false}"#)
                .unwrap()
                .unwrap()
                .response,
            "a"
        );
    }
}
