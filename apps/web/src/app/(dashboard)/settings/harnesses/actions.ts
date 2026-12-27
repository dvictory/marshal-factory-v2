"use server";

import { actorOf, checkApiKey, checkSetupToken, connectLoginKey, HARNESSES, isLoginProviderId, isProviderId } from "@factory/core";
import { cancelLogin, deleteConnection, endLogin, openLogin, saveConnection } from "@factory/db";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { redirect } from "next/navigation";
import { requireCan } from "../../../../principal";
import { db, sealingKey, tasks } from "../../../../services";
import { CONNECT_PATH, type KeyFormState } from "./result";

export async function saveApiKey(_previous: KeyFormState, form: FormData): Promise<KeyFormState> {
  const owner = await requireCan("change_settings");
  const provider = form.get("provider");
  if (!isProviderId(provider)) return { error: "Unknown provider." };
  const key = checkApiKey(provider, String(form.get("apiKey") ?? ""));
  if (key.kind === "refused") return { error: key.reason };
  await saveConnection(db().db, sealingKey(), provider, { method: "api_key", apiKey: key.key }, actorOf(owner.id));
  redirect(`${CONNECT_PATH}?result=saved&provider=${provider}`);
}

export async function saveSetupToken(_previous: KeyFormState, form: FormData): Promise<KeyFormState> {
  const owner = await requireCan("change_settings");
  const provider = form.get("provider");
  if (!isProviderId(provider) || HARNESSES[provider].signIn !== "setup_token") return { error: "Unknown provider." };
  const token = checkSetupToken(String(form.get("token") ?? ""));
  if (token.kind === "refused") return { error: token.reason };
  await saveConnection(db().db, sealingKey(), provider, { method: "subscription", oauthToken: token.token }, actorOf(owner.id));
  redirect(`${CONNECT_PATH}?result=token_saved&provider=${provider}`);
}

export async function disconnect(form: FormData): Promise<void> {
  await requireCan("change_settings");
  const provider = form.get("provider");
  if (!isProviderId(provider)) redirect(CONNECT_PATH);
  const deleted = await deleteConnection(db().db, provider);
  redirect(`${CONNECT_PATH}?result=${deleted ? "disconnected" : "not_connected"}&provider=${provider}`);
}

export async function startLogin(form: FormData): Promise<void> {
  const owner = await requireCan("change_settings");
  const provider = form.get("provider");
  if (!isLoginProviderId(provider)) redirect(CONNECT_PATH);
  const { login, created } = await openLogin(db().db, provider, randomUUID(), new Date());
  if (!created) redirect(CONNECT_PATH);
  try {
    await (await tasks()).start("connectLogin", [{ login: login.id, provider, actor: actorOf(owner.id) }], connectLoginKey(login.id));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "connectLogin did not start", provider, error: String(error) }));
    await endLogin(db().db, login.id, "failed", "The factory could not start the sign-in sandbox. Try again.");
  }
  redirect(CONNECT_PATH);
}

export async function cancelSignIn(form: FormData): Promise<void> {
  await requireCan("change_settings");
  const login = z.uuid().safeParse(form.get("login"));
  if (login.success) await cancelLogin(db().db, login.data);
  redirect(CONNECT_PATH);
}
