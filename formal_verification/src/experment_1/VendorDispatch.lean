import experment_1.History
import experment_1.ToolProjection

/-!
# Minimal multi-vendor engine: one request builder, one tool parser

Research question: can a new vendor/endpoint be enabled by supplying ONLY
protocol data, without altering the algorithms or the shared tool runtime?

The experiment deliberately excludes tool-definition remapping. Provider
tool-definition wire formats may differ; they are not used to locate calls.
The local runtime independently owns tool registration, validation and
execution. The vendor boundary here is only:

  (1) request/history template
  (2) tool-call location/shape in a completed provider response

Streaming framing is a separate shared parser primitive (Wire/BatchFraming)
whose rules are likewise data, and is not duplicated here.

This proof does NOT claim the DSL covers every future vendor or that it is the
mathematically smallest possible DSL. It proves extensibility and behavioral
non-interference *within* the currently specified DSL.
-/

namespace Experiment1.VendorDispatch

structure Config where
  key : String
  requestTemplate : History.Template
  toolSelector : ToolProjection.FlexibleRule
  deriving Repr

abbrev Registry := List Config

def lookup (key : String) : Registry → Option Config
  | [] => none
  | item :: rest =>
      if item.key == key then some item else lookup key rest

-- Reject empty keys and duplicate vendor/endpoint names; don't silently
-- shadow an existing definition.
def register (new : Config) (registry : Registry) : Option Registry :=
  if new.key.isEmpty then none
  else
    match lookup new.key registry with
    | none => some (new :: registry)
    | some _ => none

def requestFor (registry : Registry) (endpoint : String)
    (inputs : History.Environment) : Option History.Value :=
  (lookup endpoint registry).bind
    (fun config => History.run inputs config.requestTemplate)

def toolFor (registry : Registry) (endpoint : String)
    (completed : ToolProjection.Value) : Option ToolProjection.Call :=
  (lookup endpoint registry).bind
    (fun config => ToolProjection.projectFlexible config.toolSelector completed)

-- The tool-definition/runtime layer receives the same *unchanged* canonical
-- name + arguments whatever vendor's parser produced it. The id remains
-- available separately for matching tool results to calls.
def runtimePayload (call : ToolProjection.Call) :
    String × ToolProjection.Value :=
  (call.name, call.arguments)

-- A new endpoint with a genuinely fresh key cannot change the configuration
-- previously selected for an existing endpoint.
theorem register_preserves_existing
    (registry : Registry) (new existing : Config)
    (nonempty : new.key.isEmpty = false)
    (fresh : lookup new.key registry = none)
    (present : lookup existing.key registry = some existing) :
    (register new registry).bind (lookup existing.key) = some existing := by
  have different : new.key ≠ existing.key := by
    intro same
    rw [same, present] at fresh
    contradiction
  simp [register, nonempty, fresh, lookup, different, present]

-- Adding a fresh endpoint is *pure registry data*. No interpreter case or
-- provider-specific code must be introduced.
theorem register_enables_new
    (registry : Registry) (new : Config)
    (nonempty : new.key.isEmpty = false)
    (fresh : lookup new.key registry = none) :
    (register new registry).bind (lookup new.key) = some new := by
  simp [register, nonempty, fresh, lookup]

-- A malformed or missing endpoint cannot cause the engine to guess a default.
theorem unregistered_request_fails (registry : Registry) (endpoint : String)
    (inputs : History.Environment)
    (missing : lookup endpoint registry = none) :
    requestFor registry endpoint inputs = none := by
  simp [requestFor, missing]

theorem unregistered_tool_fails (registry : Registry) (endpoint : String)
    (completed : ToolProjection.Value)
    (missing : lookup endpoint registry = none) :
    toolFor registry endpoint completed = none := by
  simp [toolFor, missing]

-- Vendor-independent runtime theorem: if two selectors extract calls whose
-- names and original arguments are equal, the existing common tool runtime
-- is given exactly the same executable-facing tool payload.
theorem same_canonical_tool_same_payload
    (left right : Registry) (leftKey rightKey : String)
    (leftWire rightWire : ToolProjection.Value)
    (leftCall rightCall : ToolProjection.Call)
    (hl : toolFor left leftKey leftWire = some leftCall)
    (hr : toolFor right rightKey rightWire = some rightCall)
    (sameName : leftCall.name = rightCall.name)
    (sameArguments : leftCall.arguments = rightCall.arguments) :
    (toolFor left leftKey leftWire).map runtimePayload =
      (toolFor right rightKey rightWire).map runtimePayload := by
  simp [hl, hr, runtimePayload, sameName, sameArguments]

end Experiment1.VendorDispatch
