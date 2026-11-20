// Application-owned styles are separate from the UI SDK's component assets.
declare module "*.css"
declare module "*.svg" {
  const url: string
  export default url
}
