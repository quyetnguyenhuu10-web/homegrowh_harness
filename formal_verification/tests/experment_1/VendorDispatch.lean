import experment_1.VendorDispatch
import experment_1.RequestProviders
import experment_1.CompletedProviders

/-!
# Cost-focused experiment: configure 7 endpoints from 6 vendors

The *same* functions `VendorDispatch.requestFor` and `toolFor` are used for
every case. No parameter remapping engine, per-tool dispatch branch, or new
runtime signature is introduced.

Fixture names and vendor labels are DATA. The proofs in VendorDispatch.lean
quantify over every config expressible with the existing primitives.
-/

namespace Experiment1.VendorDispatchTests

open Experiment1
open VendorDispatch
open ToolProjection

def withPaths (rule : ToolProjection.Rule) : ToolProjection.FlexibleRule :=
  { identity := .fromPath rule.idPath
    namePath := rule.namePath
    argumentsPath := rule.argumentsPath }

def openAIChat : Config :=
  ⟨"openai/chat", RequestProviders.openAiChat,
    withPaths CompletedProviders.chatRule⟩

def openAIResponses : Config :=
  ⟨"openai/responses", RequestProviders.responsesTemplate,
    withPaths CompletedProviders.responsesRule⟩

def deepSeek : Config :=
  ⟨"deepseek/chat", RequestProviders.deepSeekChat,
    withPaths CompletedProviders.chatRule⟩

def mistral : Config :=
  ⟨"mistral/chat", RequestProviders.mistralChat,
    withPaths CompletedProviders.chatRule⟩

def cohere : Config :=
  ⟨"cohere/chat-v2", RequestProviders.cohereChat,
    withPaths CompletedProviders.cohereRule⟩

def anthropic : Config :=
  ⟨"anthropic/messages", RequestProviders.anthropicTemplate,
    withPaths CompletedProviders.anthropicRule⟩

def gemini : Config :=
  ⟨"gemini/generate-content", RequestProviders.geminiTemplate,
    CompletedProviders.geminiGenerateRule⟩

def registry : Registry :=
  [openAIChat, openAIResponses, deepSeek, mistral, cohere, anthropic, gemini]

-- Seven endpoint-specific templates, one request builder.
#guard requestFor registry "openai/chat" RequestProviders.input ==
  History.run RequestProviders.input RequestProviders.openAiChat
#guard requestFor registry "openai/responses" RequestProviders.input ==
  History.run RequestProviders.input RequestProviders.responsesTemplate
#guard requestFor registry "deepseek/chat" RequestProviders.input ==
  History.run RequestProviders.input RequestProviders.deepSeekChat
#guard requestFor registry "mistral/chat" RequestProviders.input ==
  History.run RequestProviders.input RequestProviders.mistralChat
#guard requestFor registry "cohere/chat-v2" RequestProviders.input ==
  History.run RequestProviders.input RequestProviders.cohereChat
#guard requestFor registry "anthropic/messages" RequestProviders.input ==
  History.run RequestProviders.input RequestProviders.anthropicTemplate
#guard requestFor registry "gemini/generate-content" RequestProviders.input ==
  History.run RequestProviders.input RequestProviders.geminiTemplate

-- Seven vendor-specific tool locations, one completed-call projector.
#guard toolFor registry "openai/chat"
  (CompletedProviders.chatResponse "call-openai") ==
  some (CompletedProviders.canonicalText "call-openai")
#guard toolFor registry "deepseek/chat"
  (CompletedProviders.chatResponse "call-deepseek") ==
  some (CompletedProviders.canonicalText "call-deepseek")
#guard toolFor registry "mistral/chat"
  (CompletedProviders.chatResponse "call-mistral") ==
  some (CompletedProviders.canonicalText "call-mistral")
#guard toolFor registry "openai/responses"
  CompletedProviders.responsesOutput ==
  some (CompletedProviders.canonicalText "response-1")
#guard toolFor registry "cohere/chat-v2"
  CompletedProviders.cohereMessage ==
  some (CompletedProviders.canonicalText "cohere-1")
#guard toolFor registry "anthropic/messages"
  CompletedProviders.anthropicMessage ==
  some (CompletedProviders.canonicalObject "toolu-1")
#guard toolFor registry "gemini/generate-content"
  CompletedProviders.geminiGenerateContent ==
  some (CompletedProviders.canonicalObject "turn-7/candidate-0/part-0")

-- Different provider call IDs are irrelevant to the shared tool-def lookup:
-- tool name and original arguments have identical executable-facing meaning.
#guard (toolFor registry "openai/chat"
    (CompletedProviders.chatResponse "openai-id")).map runtimePayload ==
  (toolFor registry "deepseek/chat"
    (CompletedProviders.chatResponse "deepseek-id")).map runtimePayload

#guard (toolFor registry "anthropic/messages"
    CompletedProviders.anthropicMessage).map runtimePayload ==
  (toolFor registry "gemini/generate-content"
    CompletedProviders.geminiGenerateContent).map runtimePayload

-- A new vendor is a data-only extension; existing choices remain identical.
def newEndpoint : Config :=
  ⟨"new-vendor/messages", RequestProviders.anthropicTemplate,
    withPaths CompletedProviders.anthropicRule⟩

#guard (register newEndpoint registry).isSome
#guard (register openAIChat registry).isNone
#guard (register { newEndpoint with key := "" } registry).isNone

#guard ((register newEndpoint registry).bind
  (fun extended => requestFor extended "openai/chat" RequestProviders.input)) ==
    requestFor registry "openai/chat" RequestProviders.input

#guard ((register newEndpoint registry).bind
  (fun extended => toolFor extended "anthropic/messages"
    CompletedProviders.anthropicMessage)) ==
    toolFor registry "anthropic/messages" CompletedProviders.anthropicMessage

#guard ((register newEndpoint registry).bind
  (fun extended => toolFor extended "new-vendor/messages"
    CompletedProviders.anthropicMessage)).isSome

-- No silent fallback to some random vendor.
#guard (requestFor registry "unknown" RequestProviders.input).isNone
#guard (toolFor registry "unknown" CompletedProviders.responsesOutput).isNone

end Experiment1.VendorDispatchTests
