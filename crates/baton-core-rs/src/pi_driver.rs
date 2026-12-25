use crate::acp::Access;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub const READ_ONLY_REFUSAL: &str =
    "Pi RPC does not enforce read-only or plan-mode sandboxing yet";

pub struct PiLaunchOpts {
    pub resume: Option<String>,
    pub fork: bool,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub access: Access,
    pub read_only: bool,
}

/// Build CLI args for `pi --mode rpc`, refusing read-only and plan-mode launches.
pub fn build_pi_args(o: &PiLaunchOpts) -> Result<Vec<String>, &'static str> {
    if o.read_only || o.access == Access::Plan {
        return Err(READ_ONLY_REFUSAL);
    }
    let mut args = vec!["--mode".to_string(), "rpc".to_string()];
    if let Some(resume) = o.resume.as_deref().filter(|s| !s.is_empty()) {
        args.push(if o.fork { "--fork" } else { "--session" }.to_string());
        args.push(resume.to_string());
    }
    if let Some(model) = o.model.as_deref().filter(|s| !s.is_empty()) {
        args.extend(["--model".to_string(), model.to_string()]);
    }
    if let Some(effort) = o.effort.as_deref().filter(|s| !s.is_empty()) {
        args.extend(["--thinking".to_string(), effort.to_string()]);
    }
    Ok(args)
}

pub fn msg_get_state(id: &str) -> Value {
    json!({
        "id": id,
        "type": "get_state",
    })
}

pub fn msg_get_available_models(id: &str) -> Value {
    json!({
        "id": id,
        "type": "get_available_models",
    })
}

/// Build a `prompt` RPC message. Images are `(mime, base64_data)` pairs; empty data entries are skipped.
pub fn msg_prompt(id: &str, message: &str, images: &[(String, String)], busy: bool) -> Value {
    let mut msg = json!({
        "id": id,
        "type": "prompt",
        "message": message,
    });
    let img_blocks: Vec<Value> = images
        .iter()
        .filter(|(_, data)| !data.is_empty())
        .map(|(mime, data)| {
            json!({
                "type": "image",
                "mimeType": mime,
                "data": data,
            })
        })
        .collect();
    if let Some(obj) = msg.as_object_mut() {
        if !img_blocks.is_empty() {
            obj.insert("images".to_string(), Value::Array(img_blocks));
        }
        if busy {
            obj.insert("streamingBehavior".to_string(), json!("steer"));
        }
    }
    msg
}

pub fn msg_abort(id: &str) -> Value {
    json!({
        "id": id,
        "type": "abort",
    })
}

/// Build a `set_model` RPC message from a `provider/modelId` string (preserving slashes in `modelId`).
pub fn msg_set_model(id: &str, model: &str) -> Result<Value, &'static str> {
    let (provider, model_id) = model
        .split_once('/')
        .ok_or("model must be in provider/modelId format")?;
    if provider.is_empty() || model_id.is_empty() {
        return Err("model must be in provider/modelId format");
    }
    Ok(json!({
        "id": id,
        "type": "set_model",
        "provider": provider,
        "modelId": model_id,
    }))
}

pub fn msg_set_thinking_level(id: &str, level: &str) -> Value {
    json!({
        "id": id,
        "type": "set_thinking_level",
        "level": level,
    })
}

#[derive(Debug, Clone, PartialEq)]
pub enum PiEvent {
    Response {
        id: String,
        command: String,
        success: bool,
        data: Value,
    },
    AgentStart,
    TextDelta {
        delta: String,
    },
    MessageEnd,
    AgentEnd,
    Ignored,
}

/// Parse one raw JSON event line from `pi --mode rpc` stdout.
pub fn parse_event(v: &Value) -> PiEvent {
    let Some(obj) = v.as_object() else {
        return PiEvent::Ignored;
    };
    let kind = obj.get("type").and_then(Value::as_str);
    match kind {
        Some("response") => {
            let Some(id) = obj.get("id").and_then(Value::as_str) else {
                return PiEvent::Ignored;
            };
            let command = obj
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let success = obj.get("success").and_then(Value::as_bool) == Some(true);
            let data = obj.get("data").cloned().unwrap_or(Value::Null);
            PiEvent::Response {
                id: id.to_string(),
                command,
                success,
                data,
            }
        }
        Some("agent_start") => PiEvent::AgentStart,
        Some("message_update") => {
            let delta = obj
                .get("assistantMessageEvent")
                .filter(|e| e.get("type").and_then(Value::as_str) == Some("text_delta"))
                .and_then(|e| e.get("delta"))
                .and_then(Value::as_str);
            match delta {
                Some(d) => PiEvent::TextDelta {
                    delta: d.to_string(),
                },
                None => PiEvent::Ignored,
            }
        }
        Some("message_end") => PiEvent::MessageEnd,
        Some("agent_end") => PiEvent::AgentEnd,
        _ => PiEvent::Ignored,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum PiEffect {
    RpcOk { id: String, data: Value },
    RpcErr { id: String, error: String },
    Status(&'static str),
    TextItem { id: String, text: String, partial: bool },
    TurnEnd { error: Option<String> },
}

/// Stateful protocol handler mirroring `PiDriver` in `core/pi.ts`.
#[derive(Debug, Default)]
pub struct PiRpcState {
    req_id: u64,
    item_seq: u64,
    cur_text: String,
    cur_item_id: Option<String>,
    pub busy: bool,
    prompts: HashSet<String>,
    pending_rpc: HashMap<String, String>,
}

impl PiRpcState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_rpc(&mut self, command: &str) -> String {
        self.req_id += 1;
        let id = format!("r_{}", self.req_id);
        self.pending_rpc.insert(id.clone(), command.to_string());
        id
    }

    pub fn register_prompt(&mut self) -> String {
        self.req_id += 1;
        let id = format!("p_{}", self.req_id);
        self.prompts.insert(id.clone());
        id
    }

    pub fn cancel_prompt(&mut self, id: &str) {
        self.prompts.remove(id);
    }

    pub fn reject_pending(&mut self, reason: &str) -> Vec<PiEffect> {
        self.prompts.clear();
        let mut effects = Vec::with_capacity(self.pending_rpc.len());
        for (id, _) in self.pending_rpc.drain() {
            effects.push(PiEffect::RpcErr {
                id,
                error: reason.to_string(),
            });
        }
        effects
    }

    pub fn handle_value(&mut self, v: &Value) -> Vec<PiEffect> {
        self.handle_event(parse_event(v))
    }

    pub fn handle_event(&mut self, event: PiEvent) -> Vec<PiEffect> {
        let mut out = Vec::new();
        match event {
            PiEvent::Response {
                id,
                command,
                success,
                data,
            } => {
                if let Some(expected_cmd) = self.pending_rpc.remove(&id) {
                    if command == expected_cmd && success {
                        out.push(PiEffect::RpcOk { id, data });
                    } else {
                        out.push(PiEffect::RpcErr {
                            id,
                            error: format!("Pi {expected_cmd} failed"),
                        });
                    }
                } else if self.prompts.remove(&id) && (command != "prompt" || !success) && !self.busy
                {
                    out.push(PiEffect::Status("idle"));
                    out.push(PiEffect::TurnEnd {
                        error: Some("Pi rejected the prompt".to_string()),
                    });
                }
            }
            PiEvent::AgentStart => {
                self.busy = true;
                self.cur_text.clear();
                self.cur_item_id = None;
                out.push(PiEffect::Status("working"));
            }
            PiEvent::TextDelta { delta } => {
                self.cur_text.push_str(&delta);
                let item_id = self.cur_item_id.get_or_insert_with(|| {
                    self.item_seq += 1;
                    format!("pi_{}", self.item_seq)
                });
                out.push(PiEffect::TextItem {
                    id: item_id.clone(),
                    text: self.cur_text.clone(),
                    partial: true,
                });
            }
            PiEvent::MessageEnd => {
                if let (Some(id), false) = (self.cur_item_id.take(), self.cur_text.is_empty()) {
                    out.push(PiEffect::TextItem {
                        id,
                        text: std::mem::take(&mut self.cur_text),
                        partial: false,
                    });
                }
            }
            PiEvent::AgentEnd => {
                if let (Some(id), false) = (self.cur_item_id.take(), self.cur_text.is_empty()) {
                    out.push(PiEffect::TextItem {
                        id,
                        text: std::mem::take(&mut self.cur_text),
                        partial: false,
                    });
                }
                if self.busy {
                    self.busy = false;
                    self.prompts.clear();
                    out.push(PiEffect::Status("idle"));
                    out.push(PiEffect::TurnEnd { error: None });
                }
            }
            PiEvent::Ignored => {}
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_read_only_and_plan_mode() {
        let ro = PiLaunchOpts {
            resume: None,
            fork: false,
            model: None,
            effort: None,
            access: Access::Ask,
            read_only: true,
        };
        assert_eq!(build_pi_args(&ro), Err(READ_ONLY_REFUSAL));

        let plan = PiLaunchOpts {
            resume: None,
            fork: false,
            model: None,
            effort: None,
            access: Access::Plan,
            read_only: false,
        };
        assert_eq!(build_pi_args(&plan), Err(READ_ONLY_REFUSAL));
    }

    #[test]
    fn builds_cli_args_for_session_fork_model_and_thinking() {
        let args = build_pi_args(&PiLaunchOpts {
            resume: Some("sess-1".into()),
            fork: false,
            model: Some("anthropic/claude-sonnet-4".into()),
            effort: Some("high".into()),
            access: Access::Edits,
            read_only: false,
        })
        .unwrap();
        assert_eq!(
            args,
            vec![
                "--mode",
                "rpc",
                "--session",
                "sess-1",
                "--model",
                "anthropic/claude-sonnet-4",
                "--thinking",
                "high",
            ]
        );

        let fork_args = build_pi_args(&PiLaunchOpts {
            resume: Some("sess-2".into()),
            fork: true,
            model: Some("".into()),
            effort: Some("".into()),
            access: Access::Full,
            read_only: false,
        })
        .unwrap();
        assert_eq!(fork_args, vec!["--mode", "rpc", "--fork", "sess-2"]);
    }

    #[test]
    fn constructs_json_rpc_messages() {
        assert_eq!(
            msg_get_state("r_1"),
            json!({"id": "r_1", "type": "get_state"})
        );
        assert_eq!(
            msg_get_available_models("r_2"),
            json!({"id": "r_2", "type": "get_available_models"})
        );
        assert_eq!(msg_abort("r_3"), json!({"id": "r_3", "type": "abort"}));
        assert_eq!(
            msg_set_thinking_level("r_4", "medium"),
            json!({"id": "r_4", "type": "set_thinking_level", "level": "medium"})
        );

        let idle_prompt = msg_prompt("p_1", "hello", &[], false);
        assert_eq!(
            idle_prompt,
            json!({"id": "p_1", "type": "prompt", "message": "hello"})
        );
        assert!(idle_prompt.get("images").is_none());
        assert!(idle_prompt.get("streamingBehavior").is_none());

        let busy_prompt = msg_prompt(
            "p_2",
            "steer now",
            &[
                ("image/png".into(), "AAAA".into()),
                ("image/jpeg".into(), "".into()),
            ],
            true,
        );
        assert_eq!(busy_prompt["streamingBehavior"], "steer");
        assert_eq!(busy_prompt["images"].as_array().unwrap().len(), 1);
        assert_eq!(
            busy_prompt["images"][0],
            json!({"type": "image", "mimeType": "image/png", "data": "AAAA"})
        );

        assert_eq!(
            msg_set_model("r_5", "openrouter/anthropic/claude-3.7-sonnet").unwrap(),
            json!({
                "id": "r_5",
                "type": "set_model",
                "provider": "openrouter",
                "modelId": "anthropic/claude-3.7-sonnet",
            })
        );
        assert!(msg_set_model("r_6", "noslash").is_err());
        assert!(msg_set_model("r_7", "/missing-provider").is_err());
        assert!(msg_set_model("r_8", "missing-model/").is_err());
    }

    #[test]
    fn parses_events_and_correlates_responses() {
        let mut st = PiRpcState::new();
        let rpc_id = st.register_rpc("get_state");
        let ok = st.handle_value(&json!({
            "type": "response",
            "id": rpc_id,
            "command": "get_state",
            "success": true,
            "data": { "sessionId": "abc" }
        }));
        assert_eq!(
            ok,
            vec![PiEffect::RpcOk {
                id: "r_1".into(),
                data: json!({ "sessionId": "abc" }),
            }]
        );

        let mismatch_id = st.register_rpc("set_model");
        let err = st.handle_value(&json!({
            "type": "response",
            "id": mismatch_id,
            "command": "abort",
            "success": true,
        }));
        assert_eq!(
            err,
            vec![PiEffect::RpcErr {
                id: "r_2".into(),
                error: "Pi set_model failed".into(),
            }]
        );

        let bad_prompt_id = st.register_prompt();
        let rej = st.handle_value(&json!({
            "type": "response",
            "id": bad_prompt_id,
            "command": "prompt",
            "success": false,
        }));
        assert_eq!(
            rej,
            vec![
                PiEffect::Status("idle"),
                PiEffect::TurnEnd {
                    error: Some("Pi rejected the prompt".into()),
                },
            ]
        );
    }

    #[test]
    fn streams_text_deltas_through_message_end_and_agent_end() {
        let mut st = PiRpcState::new();
        let _p = st.register_prompt();

        assert_eq!(
            st.handle_value(&json!({"type": "agent_start"})),
            vec![PiEffect::Status("working")]
        );
        assert!(st.busy);

        // Prompt rejection while busy is ignored (turn still active).
        assert_eq!(
            st.handle_value(&json!({
                "type": "response",
                "id": "p_1",
                "command": "prompt",
                "success": false,
            })),
            Vec::<PiEffect>::new()
        );

        assert_eq!(
            st.handle_value(&json!({
                "type": "message_update",
                "assistantMessageEvent": { "type": "text_delta", "delta": "Hel" }
            })),
            vec![PiEffect::TextItem {
                id: "pi_1".into(),
                text: "Hel".into(),
                partial: true,
            }]
        );
        assert_eq!(
            st.handle_value(&json!({
                "type": "message_update",
                "assistantMessageEvent": { "type": "text_delta", "delta": "lo" }
            })),
            vec![PiEffect::TextItem {
                id: "pi_1".into(),
                text: "Hello".into(),
                partial: true,
            }]
        );
        assert_eq!(
            st.handle_value(&json!({
                "type": "message_update",
                "assistantMessageEvent": { "type": "other_delta", "delta": "ignored" }
            })),
            Vec::<PiEffect>::new()
        );
        assert_eq!(
            st.handle_value(&json!({"type": "message_end"})),
            vec![PiEffect::TextItem {
                id: "pi_1".into(),
                text: "Hello".into(),
                partial: false,
            }]
        );
        assert_eq!(
            st.handle_value(&json!({"type": "agent_end"})),
            vec![
                PiEffect::Status("idle"),
                PiEffect::TurnEnd { error: None },
            ]
        );
        assert!(!st.busy);
    }

    #[test]
    fn agent_end_flushes_pending_text_without_message_end() {
        let mut st = PiRpcState::new();
        st.handle_value(&json!({"type": "agent_start"}));
        st.handle_value(&json!({
            "type": "message_update",
            "assistantMessageEvent": { "type": "text_delta", "delta": "Done" }
        }));
        assert_eq!(
            st.handle_value(&json!({"type": "agent_end"})),
            vec![
                PiEffect::TextItem {
                    id: "pi_1".into(),
                    text: "Done".into(),
                    partial: false,
                },
                PiEffect::Status("idle"),
                PiEffect::TurnEnd { error: None },
            ]
        );
    }
}
