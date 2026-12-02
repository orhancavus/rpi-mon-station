import packageJson from "@/package.json";

export const APP_NAME: string = packageJson.name;
export const APP_VERSION: string = packageJson.version;
export const APP_VERSION_TAG = `v${APP_VERSION}`;
