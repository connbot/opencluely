/// <reference types="vite/client" />

import type { OpenCluelyApi } from '../../preload/index';

declare global {
  interface Window {
    opencluely: OpenCluelyApi;
  }
}

export {};
