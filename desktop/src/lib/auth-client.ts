import { createAuthClient } from "better-auth/react";
import { usernameClient } from "better-auth/client/plugins";

export function createClient(baseURL: string) {
  return createAuthClient({ baseURL: `${baseURL.replace(/\/$/, "")}/api/auth`, plugins: [usernameClient()] });
}
