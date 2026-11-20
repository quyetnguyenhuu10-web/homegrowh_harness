/** The Browser extension runs only inside an independent Electron main
 * process. Its compile-time surface is deliberately limited to the three
 * native application APIs this plugin actually consumes. The runtime
 * import is resolved by Electron itself, never by the desktop Host. */
declare module "electron" {
  export const app: {
    getPath(name: string): string;
    setPath(name: string, path: string): void;
    whenReady(): Promise<void>;
  };
}
