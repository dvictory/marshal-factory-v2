import { webhookOriginOf } from "@factory/core";
import { authConfig } from "./auth";

export const webhookOrigin = (): string => webhookOriginOf(process.env, authConfig(process.env).baseURL);
