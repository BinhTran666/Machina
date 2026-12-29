use crate::{
    Failure,
    acp::{Capabilities, EmbeddedResource, McpServer, PromptBlock},
};
use machina_domain::session::ModelId;
use serde::Deserialize;
use serde_json::Value;

/// Only host-reviewed endpoints. No shell commands, headers or credentials.
pub struct HttpServer<'a> {
    pub name: &'a str,
    pub url: &'a str,
}

pub(super) fn mcp<'a>(
    servers: &[HttpServer<'a>],
    caps: &Capabilities,
) -> Result<Vec<McpServer<'a>>, Failure> {
    if !servers.is_empty() && !caps.mcp_capabilities.http {
        return Err(Failure::Unsupported);
    }
    servers
        .iter()
        .map(|s| {
            if s.name.is_empty()
                || !s.url.starts_with("https://")
                || s.url.contains('@')
                || s.url.chars().any(char::is_whitespace)
            {
                return Err(Failure::Rejected);
            }
            Ok(McpServer::Http {
                name: s.name,
                url: s.url,
                headers: [],
            })
        })
        .collect()
}

pub enum Attachment<'a> {
    Image { mime_type: &'a str, base64: &'a str },
    Text { uri: &'a str, text: &'a str },
}

pub struct Prompt<'a> {
    pub text: &'a str,
    pub attachments: &'a [Attachment<'a>],
}

impl<'a> Prompt<'a> {
    pub fn text(text: &'a str) -> Self {
        Self {
            text,
            attachments: &[],
        }
    }

    pub(super) fn blocks(&self, caps: &Capabilities) -> Result<Vec<PromptBlock<'a>>, Failure> {
        if self.text.trim().is_empty() && self.attachments.is_empty() {
            return Err(Failure::Rejected);
        }
        let mut remaining = crate::acp::MAX_FRAME;
        let mut charge = |len: usize| -> Result<(), Failure> {
            remaining = remaining.checked_sub(len).ok_or(Failure::Oversized)?;
            Ok(())
        };
        charge(self.text.len())?;
        let mut blocks = Vec::new();
        if !self.text.is_empty() {
            blocks.push(PromptBlock::Text { text: self.text });
        }
        for attachment in self.attachments {
            charge(64)?;
            blocks.push(match attachment {
                Attachment::Image { mime_type, base64 } if caps.prompt_capabilities.image => {
                    charge(mime_type.len() + base64.len())?;
                    PromptBlock::Image {
                        mime_type,
                        data: base64,
                    }
                }
                Attachment::Text { uri, text } if caps.prompt_capabilities.embedded_context => {
                    charge(uri.len() + text.len())?;
                    PromptBlock::Resource {
                        resource: EmbeddedResource { uri, text },
                    }
                }
                Attachment::Image { .. } | Attachment::Text { .. } => {
                    return Err(Failure::Unsupported);
                }
            });
        }
        Ok(blocks)
    }
}

/// Session-scoped discovery. Empty until the agent advertises a model selector.
#[derive(Default)]
pub struct Models {
    pub available: Vec<ModelId>,
    pub current: Option<ModelId>,
    pub(super) config_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelSelector {
    id: String,
    current_value: String,
    options: Vec<ModelItem>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ModelItem {
    Group { options: Vec<ModelChoice> },
    Single(ModelChoice),
}

#[derive(Deserialize)]
struct ModelChoice {
    value: String,
}

fn model(value: String) -> Result<ModelId, Failure> {
    ModelId::new(value).map_err(|_| Failure::Malformed)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigOptionsResponse {
    #[serde(default)]
    config_options: Option<Vec<Value>>,
}

impl Models {
    pub(super) fn from_response(response: &Value) -> Result<Self, Failure> {
        let parsed =
            ConfigOptionsResponse::deserialize(response).map_err(|_| Failure::Malformed)?;
        match parsed.config_options {
            None => Ok(Self::default()),
            Some(options) => Self::parse(&options),
        }
    }

    pub(super) fn parse(options: &[Value]) -> Result<Self, Failure> {
        // Other categories and future selector types have their own schemas.
        const CATEGORY: &str = "category";
        const TYPE: &str = "type";
        let mut models = Self::default();
        for option in options {
            if option[CATEGORY] != "model" || option[TYPE] != "select" {
                continue;
            }
            // ACP v1 allows multiple options in the same category; array order sets priority.
            if models.config_id.is_some() {
                continue;
            }
            let selector = ModelSelector::deserialize(option).map_err(|_| Failure::Malformed)?;
            if selector.id.is_empty() {
                return Err(Failure::Malformed);
            }
            models.config_id = Some(selector.id);
            models.current = Some(model(selector.current_value)?);
            for item in selector.options {
                match item {
                    ModelItem::Group { options } => {
                        for entry in options {
                            models.available.push(model(entry.value)?);
                        }
                    }
                    ModelItem::Single(entry) => models.available.push(model(entry.value)?),
                }
            }
        }
        Ok(models)
    }
}
