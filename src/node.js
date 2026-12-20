// The entry for Node.js, Bun and Deno: the core (index.js) plus the Node built-ins its
// file features use (the CLI's saved sign-in, runFile, cudaLibs.detect with paths, and
// relayed transfer: TLS to a relay, X25519 and AES-GCM), and Web Crypto where it is not
// global (Node 18).
// Edge runtimes get index.js alone. See platform.js.
import * as crypto from "node:crypto";
import * as dns from "node:dns";
import * as fs from "node:fs";
import * as module from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import * as url from "node:url";
import { provide } from "./platform.js";

provide({ crypto, dns, fs, module, net, os, path, tls, url });

export * from "./index.js";
