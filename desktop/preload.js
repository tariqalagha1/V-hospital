/**
 * Preload: the only bridge between the sandboxed page and the shell.
 * It deliberately exposes nothing beyond a read-only version string — the web app does not need
 * desktop privileges, so it does not get any.
 */
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('vhShell', Object.freeze({
  kind: 'electron',
  versions: Object.freeze({
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  }),
}));
