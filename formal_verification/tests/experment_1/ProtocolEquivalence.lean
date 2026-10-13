import experment_1.ProtocolNeutrality

/-!
# Distinct wire schemas; identical canonical event semantics

Here the two raw protocols intentionally have disjoint event names, object
paths and key representations (text vs number). The theorem is instantiated
without modifying the engine or adding a provider branch.
-/

namespace Experiment1.ProtocolEquivalence

open Experiment1
open ToolProjection

def schemaA : Wire.Rule :=
  { beginWhen := [⟨[.field "kind"], .text "start"⟩],
    fragmentWhen := [⟨[.field "kind"], .text "arg"⟩],
    endWhen := [⟨[.field "kind"], .text "stop"⟩],
    keyPath := [.field "key"],
    idPath := [.field "id"],
    namePath := [.field "name"],
    fragmentPath := [.field "bytes"] }

def schemaB : Wire.Rule :=
  { beginWhen := [⟨[.field "phase"], .text "begin"⟩],
    fragmentWhen := [⟨[.field "phase"], .text "append"⟩],
    endWhen := [⟨[.field "phase"], .text "close"⟩],
    keyPath := [.field "slot"],
    idPath := [.field "item", .field "identifier"],
    namePath := [.field "item", .field "function"],
    fragmentPath := [.field "payload", .field "fragment"] }

def wireA : List Value :=
  [ .object [("kind", .text "start"), ("key", .text "0"),
      ("id", .text "t0"), ("name", .text "get_weather")],
    .object [("kind", .text "arg"), ("key", .text "0"),
      ("bytes", .text "{}")],
    .object [("kind", .text "stop"), ("key", .text "0")] ]

def wireB : List Value :=
  [ .object [("phase", .text "begin"), ("slot", .natural 0),
      ("item", .object [
        ("identifier", .text "t0"), ("function", .text "get_weather")])],
    .object [("phase", .text "append"), ("slot", .natural 0),
      ("payload", .object [("fragment", .text "{}")])],
    .object [("phase", .text "close"), ("slot", .natural 0)] ]

def canonical : List Wire.Tagged :=
  [⟨"0", .identity "t0" "get_weather"⟩,
   ⟨"0", .arguments "{}"⟩,
   ⟨"0", .finish⟩]

#guard (match ProtocolNeutrality.normalize schemaA wireA with
  | .ok tagged => tagged == canonical
  | .error _ => false)

#guard (match ProtocolNeutrality.normalize schemaB wireB with
  | .ok tagged => tagged == canonical
  | .error _ => false)

def validator (args : String) : Bool := args == "{}"
def initial : ToolCall.State validator := {}

-- Concrete instance of the UNIVERSAL representation-independence theorem.
theorem two_wire_protocols_same_result :
    ProtocolNeutrality.normalize schemaA wireA = .ok canonical →
    ProtocolNeutrality.normalize schemaB wireB = .ok canonical →
    ProtocolNeutrality.interpret schemaA .explicitEnd validator "0" wireA initial =
      ProtocolNeutrality.interpret schemaB .explicitEnd validator "0" wireB initial := by
  intro left_normalizes right_normalizes
  exact ProtocolNeutrality.provider_independent
    schemaA schemaB wireA wireB canonical
    .explicitEnd validator "0" initial left_normalizes right_normalizes

def finalArgs (result : Except String (ToolCall.State validator)) :
    Option String :=
  match result with
  | .error _ => none
  | .ok state => state.ready.map (fun call => call.arguments)

#guard finalArgs (ProtocolNeutrality.interpret
  schemaA .explicitEnd validator "0" wireA initial) == some "{}"
#guard finalArgs (ProtocolNeutrality.interpret
  schemaB .explicitEnd validator "0" wireB initial) == some "{}"

end Experiment1.ProtocolEquivalence
