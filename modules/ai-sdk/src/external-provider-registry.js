import path from "node:path";
import { pathToFileURL } from "node:url";

import { BUILT_IN_BACKENDS as BUILT_IN_BACKEND_ENTRIES } from "./built-in-backends.js";
import { loadEnvConfig } from "./shared.js";

const BUILT_IN_BACKENDS = new Set(BUILT_IN_BACKEND_ENTRIES.map((entry) => entry.backend));
const BUILT_IN_ALIASES = new Set(
  BUILT_IN_BACKEND_ENTRIES.flatMap((entry) => entry.aliases),
);

const registryPromises = new Map();
let externalProviderImportNonce = 0;

function appendProviderModulePaths(parts, value) {
  if (Array.isArray(value)) {
    for (const entry of value) {
      appendProviderModulePaths(parts, entry);
    }
    return;
  }
  const raw = String(value || "").trim();
  if (!raw) {
    return;
  }
  for (const item of splitProviderModulePathString(raw)) {
    const normalized = item.trim();
    if (normalized) {
      parts.push(normalized);
    }
  }
}

function looksLikeProviderModulePath(value) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return false;
  }
  return (
    normalized.startsWith("/") ||
    normalized.startsWith("./") ||
    normalized.startsWith("../") ||
    normalized.startsWith("~/") ||
    normalized.startsWith("file:") ||
    normalized.includes("/") ||
    normalized.includes("\\") ||
    /\.[cm]?[jt]sx?$/i.test(normalized) ||
    /^[A-Za-z]:[\\/]/.test(normalized)
  );
}

function splitProviderModulePathString(raw) {
  const normalized = String(raw || "").trim();
  if (!normalized) {
    return [];
  }

  const platformParts = normalized
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
  if (platformParts.length > 1 || !normalized.includes(",")) {
    return platformParts;
  }

  const commaParts = normalized
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (commaParts.length > 1 && commaParts.every(looksLikeProviderModulePath)) {
    return commaParts;
  }

  return platformParts;
}

function listProviderModulePathsFromValue(rawValue) {
  const parts = [];
  appendProviderModulePaths(parts, rawValue);
  return [...new Set(parts)];
}

function resolveProviderModulePaths(options = {}) {
  const envConfig = loadEnvConfig(options.configFile);
  return [
    ...listProviderModulePathsFromValue(process.env.AISDK_PROVIDER_PATH),
    ...listProviderModulePathsFromValue(envConfig?.AISDK_PROVIDER_PATH),
  ].filter((value, index, array) => array.indexOf(value) === index);
}

function normalizeName(value) {
  return String(value || "").trim().toLowerCase();
}

function createRegistry() {
  return {
    descriptors: [],
    byBackend: new Map(),
    aliasToBackend: new Map(),
  };
}

function registerAlias(registry, alias, backend, sourcePath) {
  const normalizedAlias = normalizeName(alias);
  if (!normalizedAlias) {
    return;
  }
  if ((BUILT_IN_BACKENDS.has(normalizedAlias) || BUILT_IN_ALIASES.has(normalizedAlias)) && normalizedAlias !== backend) {
    throw new Error(
      `External AI SDK provider alias "${normalizedAlias}" from ${sourcePath} conflicts with built-in backend "${normalizedAlias}".`,
    );
  }
  const existingBackend = registry.aliasToBackend.get(normalizedAlias);
  if (existingBackend && existingBackend !== backend) {
    throw new Error(
      `External AI SDK provider alias "${normalizedAlias}" from ${sourcePath} conflicts with backend "${existingBackend}".`,
    );
  }
  registry.aliasToBackend.set(normalizedAlias, backend);
}

function validateDescriptor(descriptor, sourcePath) {
  if (!descriptor || typeof descriptor !== "object") {
    throw new Error(`External AI SDK provider module ${sourcePath} contains an invalid provider descriptor.`);
  }
  const backend = normalizeName(descriptor.backend);
  if (!backend) {
    throw new Error(`External AI SDK provider module ${sourcePath} is missing provider.backend.`);
  }
  if (BUILT_IN_BACKENDS.has(backend) || BUILT_IN_ALIASES.has(backend)) {
    throw new Error(
      `External AI SDK provider backend "${backend}" from ${sourcePath} conflicts with a built-in backend.`,
    );
  }
  const variant = String(descriptor.variant || "").trim();
  if (!variant) {
    throw new Error(`External AI SDK provider "${backend}" from ${sourcePath} is missing provider.variant.`);
  }
  if (typeof descriptor.createSession !== "function") {
    throw new Error(`External AI SDK provider "${backend}" from ${sourcePath} is missing provider.createSession().`);
  }
  const aliases = Array.isArray(descriptor.aliases) ? descriptor.aliases.map((item) => normalizeName(item)).filter(Boolean) : [];
  const optionalFn = (fieldName) => {
    const value = descriptor[fieldName];
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value !== "function") {
      throw new Error(
        `External AI SDK provider "${backend}" from ${sourcePath} has provider.${fieldName} `
          + `but it is not a function (got ${typeof value}).`,
      );
    }
    return value;
  };
  return {
    backend,
    variant,
    aliases,
    createSession: descriptor.createSession,
    isSupported: optionalFn("isSupported"),
    resolveResumeContext: optionalFn("resolveResumeContext"),
    buildResumeArgs: optionalFn("buildResumeArgs"),
    findSessionPath: optionalFn("findSessionPath"),
    getQuota: optionalFn("getQuota"),
    getQuotaList: optionalFn("getQuotaList"),
    readCachedQuota: optionalFn("readCachedQuota"),
    readCachedQuotaList: optionalFn("readCachedQuotaList"),
    sourcePath,
  };
}

async function loadRegistry(modulePaths) {
  const registry = createRegistry();
  for (const modulePath of modulePaths) {
    let importedModule;
    try {
      const resolvedPath = path.isAbsolute(modulePath) ? modulePath : path.resolve(modulePath);
      const moduleUrl = pathToFileURL(resolvedPath);
      moduleUrl.searchParams.set("conductor-ai-sdk-provider-attempt", String(++externalProviderImportNonce));
      importedModule = await import(moduleUrl.href);
    } catch (error) {
      throw new Error(`Failed to load external AI SDK provider module ${modulePath}: ${error?.message || error}`);
    }
    const providers = Array.isArray(importedModule?.providers) ? importedModule.providers : [];
    if (providers.length === 0) {
      throw new Error(`External AI SDK provider module ${modulePath} must export a non-empty providers array.`);
    }
    for (const rawDescriptor of providers) {
      const descriptor = validateDescriptor(rawDescriptor, modulePath);
      if (registry.byBackend.has(descriptor.backend)) {
        throw new Error(
          `External AI SDK provider backend "${descriptor.backend}" is declared more than once (latest: ${modulePath}).`,
        );
      }
      registry.descriptors.push(descriptor);
      registry.byBackend.set(descriptor.backend, descriptor);
      registerAlias(registry, descriptor.backend, descriptor.backend, modulePath);
      for (const alias of descriptor.aliases) {
        registerAlias(registry, alias, descriptor.backend, modulePath);
      }
    }
  }
  return registry;
}

export async function getExternalProviderRegistry(options = {}) {
  const modulePaths = resolveProviderModulePaths(options);
  const cacheKey = modulePaths.join("\0");
  if (!registryPromises.has(cacheKey)) {
    const loadPromise = loadRegistry(modulePaths).catch((error) => {
      registryPromises.delete(cacheKey);
      throw error;
    });
    registryPromises.set(cacheKey, loadPromise);
  }
  return registryPromises.get(cacheKey);
}

export async function resolveExternalBackend(backend, options = {}) {
  const normalized = normalizeName(backend);
  if (!normalized) {
    return "";
  }
  const registry = await getExternalProviderRegistry(options);
  return registry.aliasToBackend.get(normalized) || normalized;
}

export async function getExternalProviderDescriptor(backend, options = {}) {
  const normalized = normalizeName(backend);
  if (!normalized) {
    return null;
  }
  const registry = await getExternalProviderRegistry(options);
  const resolvedBackend = registry.aliasToBackend.get(normalized) || normalized;
  return registry.byBackend.get(resolvedBackend) || null;
}

export function resetExternalProviderRegistryForTests() {
  registryPromises.clear();
}
