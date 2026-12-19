export type LocalRuntimeCallHandler = (
  method: string,
  args: readonly unknown[],
) => Promise<unknown>;

export type LocalRuntimePeer = Readonly<{
  id: string;
  callClient: LocalRuntimeCallHandler;
  onClose: (listener: () => void) => () => void;
}>;

/** Lifecycle checks always include reads. Only a work check may omit passive polling. */
export type LocalRuntimeIdleScope = "all" | "exclude-passive-polls";

export type LocalRuntimeOwner = Readonly<{
  call: (
    method: string,
    args: readonly unknown[],
    peer: LocalRuntimePeer,
  ) => Promise<unknown>;
  subscribe: (listener: (event: unknown) => void) => () => void;
  stop: () => Promise<void>;
  /** Synchronous activity snapshot; stable after stop has closed intake. */
  isIdle?: (scope?: LocalRuntimeIdleScope) => boolean;
  /** Settles only after stopped-owner execution and persistence have finished. */
  whenIdle?: () => Promise<void>;
}>;

export type LocalRuntimeConnection = Readonly<{
  ownership: "owner" | "client";
  call: (method: string, args?: readonly unknown[]) => Promise<unknown>;
  subscribe: (listener: (event: unknown) => void) => () => void;
  setClientHandler: (handler: LocalRuntimeCallHandler) => void;
  onClose: (listener: () => void) => () => void;
  close: () => Promise<void>;
  /** Explicit attachment to the same live owner; never elects or replays work. */
  reconnect: () => Promise<boolean>;
  /** Only the owning connection can synchronously observe its idle fence. */
  isOwnerIdle: (scope?: LocalRuntimeIdleScope) => boolean;
  /** Closes intake in the same turn as the idle check; clients never close owners. */
  closeIfIdle: () => Promise<boolean>;
}>;

export type LocalRuntimeConnectionOptions = Readonly<{
  directory: string;
  identity: string;
  createOwner: () => Promise<LocalRuntimeOwner>;
  startupTimeoutMs?: number;
}>;

export type LocalRuntimeEndpoint = Readonly<{
  version: 1;
  identity: string;
  pid: number;
  port: number;
  token: string;
}>;
