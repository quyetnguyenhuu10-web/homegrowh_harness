export type ComposerOption<T=unknown> = {label:string;description?:string;value:T}
export type ModelItem = {model_id:string;name:string;provider:string;description?:string;context_limit?:number}
export type ComposerSelect = {kind?:'select';id:string;label:string;options:readonly ComposerOption[];selectedIndex?:number;dependsOn?:{id:string;optionsByValue:Readonly<Record<string,readonly ComposerOption[]>>;selectedIndexByValue?:Readonly<Record<string,number>>}}
export type ComposerModel = {kind:'model';id:string;label:string;models:readonly ModelItem[];selectedIndex?:number}
export type ComposerContext = {kind:'context_window';usageBuffer:{value():{used:number|null;limit:number}}}
export type ComposerItem = ComposerSelect|ComposerModel|ComposerContext
export type ModelSelection = {model_id:string;reasoning_effort?:string}
export type ValidationOptions = {allowEmptyModels?:boolean}
