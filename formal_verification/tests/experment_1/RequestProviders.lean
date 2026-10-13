import experment_1.History

/-!
Independent data-only request templates exercising the SAME `History.run`
interpreter for: OpenAI Chat, OpenAI Responses, Anthropic Messages, DeepSeek
Chat, Mistral Chat, Cohere v2 Chat, and Gemini generateContent.
Provider names occur in fixture names only, not in the interpreter.
-/

namespace Experiment1.RequestProviders
open Experiment1.History

def dbSnapshot : Value := .array [
  .object [("role", .text "user"), ("content", .text "hello")],
  .object [("role", .text "assistant"), ("content", .text "hi")]]

def currentSnapshot : Value := .array [
  .object [("role", .text "user"), ("content", .text "run get_weather")]]

def input : Environment :=
  [ ("model", .text "example-model"),
    ("system", .text "You are a helpful assistant"),
    ("history", dbSnapshot),
    ("current", currentSnapshot) ]

def conversation : Template :=
  .arrayConcat (.source "history") (.source "current")

def systemMessage : Template :=
  .objectMerge
    (.field "role" (.constant (.text "system")))
    (.field "content" (.source "system"))

def modelField : Template := .field "model" (.source "model")

-- OpenAI, DeepSeek, Mistral and Cohere all have Chat-like top-level layouts,
-- although their detailed options and tool schemas can still differ.
def chatTemplate : Template :=
  .objectMerge modelField
    (.objectMerge
      (.field "messages" (.arrayConcat (.singleton systemMessage) conversation))
      (.field "stream" (.constant (.boolean true))))

def openAiChat : Template := chatTemplate
def deepSeekChat : Template := chatTemplate
def mistralChat : Template := chatTemplate
def cohereChat : Template := chatTemplate

def responsesTemplate : Template :=
  .objectMerge modelField
    (.objectMerge
      (.field "instructions" (.source "system"))
      (.field "input" conversation))

def anthropicTemplate : Template :=
  .objectMerge
    (.field "system" (.source "system"))
    (.objectMerge
      (.field "messages" conversation)
      (.objectMerge modelField
        (.field "max_tokens" (.constant (.natural 512)))))

def geminiRole : Template :=
  .ifEquals
    (.select (.source "row") [.field "role"])
    (.text "assistant")
    (.constant (.text "model"))
    (.select (.source "row") [.field "role"])

-- Content is nested in parts[] instead of a direct top-level message.content.
def geminiRow : Template :=
  .objectMerge
    (.field "role" geminiRole)
    (.field "parts"
      (.singleton
        (.field "text" (.select (.source "row") [.field "content"]))))

def geminiConversation : Template :=
  .arrayConcat
    (.mapRows "history" "row" geminiRow)
    (.mapRows "current" "row" geminiRow)

def geminiTemplate : Template :=
  .objectMerge
    (.field "systemInstruction"
      (.field "parts" (.singleton (.field "text" (.source "system")))))
    (.field "contents" geminiConversation)

def chatHistory : Value := .array [
  .object [("role", .text "system"),
    ("content", .text "You are a helpful assistant")],
  .object [("role", .text "user"), ("content", .text "hello")],
  .object [("role", .text "assistant"), ("content", .text "hi")],
  .object [("role", .text "user"), ("content", .text "run get_weather")]]

def chatExpected : Value := .object [
  ("model", .text "example-model"),
  ("messages", chatHistory),
  ("stream", .boolean true)]

-- Four chat-compatible endpoints use the same template without extra code.
#guard run input openAiChat == some chatExpected
#guard run input deepSeekChat == some chatExpected
#guard run input mistralChat == some chatExpected
#guard run input cohereChat == some chatExpected

#guard run input responsesTemplate == some (.object [
  ("model", .text "example-model"),
  ("instructions", .text "You are a helpful assistant"),
  ("input", .array [
    .object [("role", .text "user"), ("content", .text "hello")],
    .object [("role", .text "assistant"), ("content", .text "hi")],
    .object [("role", .text "user"), ("content", .text "run get_weather")]])])

#guard run input anthropicTemplate == some (.object [
  ("system", .text "You are a helpful assistant"),
  ("messages", .array [
    .object [("role", .text "user"), ("content", .text "hello")],
    .object [("role", .text "assistant"), ("content", .text "hi")],
    .object [("role", .text "user"), ("content", .text "run get_weather")]]),
  ("model", .text "example-model"),
  ("max_tokens", .natural 512)])

#guard ((run input geminiTemplate).bind (fun value =>
  select value [.field "systemInstruction", .field "parts", .index 0, .field "text"]))
    == some (.text "You are a helpful assistant")

#guard ((run input geminiTemplate).bind (fun value =>
  select value [.field "contents", .index 1, .field "role"]))
    == some (.text "model")

#guard ((run input geminiTemplate).bind (fun value =>
  select value [.field "contents", .index 2, .field "parts", .index 0, .field "text"]))
    == some (.text "run get_weather")

-- Introducing a new option (as data) leaves the evaluator unchanged.
def withReasoning (base : Template) : Template :=
  .objectMerge base (.field "reasoning_effort" (.constant (.text "high")))

#guard (run input (withReasoning openAiChat) == some (.object [
  ("model", .text "example-model"), ("messages", chatHistory),
  ("stream", .boolean true), ("reasoning_effort", .text "high")]))

-- Missing history fails for *all* of these templates, rather than creating
-- an incomplete model request. DB conversion happens before this evaluation.
def missingHistory : Environment :=
  [("model", .text "example-model"),
   ("system", .text "You are a helpful assistant"),
   ("current", currentSnapshot)]

#guard (run missingHistory openAiChat).isNone
#guard (run missingHistory responsesTemplate).isNone
#guard (run missingHistory anthropicTemplate).isNone
#guard (run missingHistory geminiTemplate).isNone

end Experiment1.RequestProviders
