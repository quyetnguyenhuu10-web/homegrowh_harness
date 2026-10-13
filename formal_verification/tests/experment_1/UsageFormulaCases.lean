import experment_1.UsageFormula

namespace Experiment1.UsageFormulaCases

open Experiment1.UsageFormula

def simple : Expr := .add (.ref "prompt") (.ref "completion")

def deepSeek : Expr :=
  .coalesce
    (.add (.add (.ref "prompt_cache") (.ref "prompt_cache_miss"))
      (.ref "completion"))
    simple

def openAiFields : Environment :=
  [("prompt", 100), ("prompt_cache", 80), ("completion", 20)]

def deepSeekFields : Environment :=
  [("prompt", 100), ("prompt_cache", 60),
   ("prompt_cache_miss", 40), ("completion", 50)]

#guard eval openAiFields simple == some 120
#guard eval deepSeekFields deepSeek == some 150
#guard eval [("prompt", 100), ("completion", 50)] deepSeek == some 150
#guard eval [("prompt_cache", 60), ("prompt_cache_miss", 40),
             ("completion", 50)] deepSeek == some 150

-- 0 is a real cache measurement, not a request to fall back.
#guard eval [("prompt_cache", 0), ("prompt_cache_miss", 40),
             ("completion", 50)] deepSeek == some 90

-- Missing a component is different from replacing it with 0.
#guard eval [("prompt", 100)] simple == none

def registry : Registry :=
  [("openai", simple), ("deepseek", deepSeek), ("nanoGPT", simple)]

#guard usageFor registry openAiFields "openai" == some 120
#guard usageFor registry deepSeekFields "deepseek" == some 150
#guard usageFor (("future-provider", .subtract simple (.constant 2)) :: registry)
  openAiFields "future-provider" == some 118
#guard usageFor (("future-provider", .subtract simple (.constant 2)) :: registry)
  openAiFields "openai" == some 120

end Experiment1.UsageFormulaCases
