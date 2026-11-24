export type PresentationRow = {type:string; id?:string}
export type ErrorBanner = {type:'error_banner';summary:string;raw:string;status:'warning'|'waring'|'success'|'error'}
export type ContextUsage = {used:number|null;limit:number}
export type Observable<T> = {value():T;subscribe(listener:(value:T)=>void):()=>void}
export type MutableObservable<T> = Observable<T> & {set(value:T):void}
export type PageResponse = {requestId:number;hasMore:boolean;hasOlder?:boolean;hasNewer?:boolean;rejected?:boolean}
export type PageDirection = 'older'|'newer'
export type RenderMutation<R> = {type:'append'|'prepend';items:readonly R[]}|{type:'update';id:string;item:R}|{type:'splice';index:number;deleteCount:number;items:readonly R[]}|{type:'trim_start'|'trim_end';count:number}|{type:'clear'}
export type RenderChange<R> = {type:'error_banner';item:ErrorBanner}|{type:'append'|'prepend';items:readonly R[];response?:PageResponse}|{type:'update';id:string;item:R}|{type:'trim_start'|'trim_end';count:number}|{type:'clear'}|{type:'batch';mutations:readonly RenderMutation<R>[];direction?:PageDirection;response?:PageResponse}
export type RenderBuffer<R> = {snapshot():readonly R[];historyEdges():Readonly<{hasOlder:boolean;hasNewer:boolean}>|undefined;subscribe(listener:(change:RenderChange<R>)=>void):()=>void;push(item:R|ErrorBanner):void;append(items:readonly R[],response?:PageResponse):void;prepend(items:readonly R[],response?:PageResponse):void;update(id:string,item:R):boolean;trimStart(count:number):void;trimEnd(count:number):void;batch(mutations:readonly RenderMutation<R>[],direction?:PageDirection,response?:PageResponse):void;reconcileSnapshot(next:readonly R[],direction?:PageDirection,response?:PageResponse):void;clear():void}
/** Default reconciles by stable ID and returns a copied array. Legacy append-only
 * consumers must request their policy explicitly; neither mode owns history. */
export type RenderBufferOptions<R> = {reconcile?:boolean;snapshot?:'copy'|'live';equals?:(left:R,right:R)=>boolean}
export type RetryRow = {id?:string;type:'tool';name:'retry';payload:{status:'running'|'completed'|'failed';attempt:number;maximum:number;turnId:string;waitUntilMs?:number;upcomingAttempt?:number};lifecycle?:{status:'running'|'completed'|'failed';startedAtMs:number;finishedAtMs?:number;token?:number}}
export type ImageAsset = {id:string;mime:string;size:number;kind?:'image'}
export type ImageGenerationRow = {id:string;type:'generated_image';status:'running'|'generating'|'completed'|'failed';images:ImageAsset[]}
