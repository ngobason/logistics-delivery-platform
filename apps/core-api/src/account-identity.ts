import { z } from "zod";

export const accountEmail = z.string().trim().pipe(z.email().max(255));
export const accountRole = z.enum(["CUSTOMER", "DRIVER", "DISPATCHER", "ADMIN"]);
// PostgreSQL btrim uses the same whitespace set as String.trim().
export const EMAIL_WHITESPACE = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
export const MATCH_ACCOUNT_EMAIL = "lower(btrim(email, $2)) = lower($1)";
