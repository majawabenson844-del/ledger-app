import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const configuredAppUrl = Deno.env.get("APP_URL");
const corsHeaders = {
  "Access-Control-Allow-Origin": configuredAppUrl ? new URL(configuredAppUrl).origin : "null",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

Deno.serve(async request => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceRoleKey || !configuredAppUrl) {
    return jsonResponse({ error: "Username sign-in is not configured." }, 503);
  }

  try {
    const body = await request.json();
    const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!/^[a-z0-9._-]{3,30}$/.test(username) || password.length < 1 || password.length > 128) {
      return jsonResponse({ error: "Username or password is incorrect." }, 401);
    }

    const clientIp = request.headers.get("cf-connecting-ip") ?? "unknown";
    const fingerprintBytes = new TextEncoder().encode(`${clientIp}:${username}`);
    const digest = await crypto.subtle.digest("SHA-256", fingerprintBytes);
    const fingerprint = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
    const { data: permitted, error: limitError } = await admin.rpc("consume_username_login_attempt", {
      p_fingerprint: fingerprint
    });
    if (limitError) {
      console.error("Could not check username login rate limit:", limitError.message);
      return jsonResponse({ error: "Sign-in is temporarily unavailable. Try again later." }, 503);
    }
    if (!permitted) return jsonResponse({ error: "Too many sign-in attempts. Try again in 15 minutes." }, 429);

    const { data: profile, error: profileError } = await admin
      .from("customer_profiles")
      .select("email")
      .eq("username", username)
      .maybeSingle();
    if (profileError) {
      console.error("Could not look up customer login:", profileError.message);
      return jsonResponse({ error: "Sign-in is temporarily unavailable. Try again later." }, 503);
    }
    if (!profile?.email) return jsonResponse({ error: "Username or password is incorrect." }, 401);

    const authClient = createClient(supabaseUrl, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
    const { data, error } = await authClient.auth.signInWithPassword({ email: profile.email, password });
    if (error || !data.session) return jsonResponse({ error: "Username or password is incorrect." }, 401);

    const { error: clearLimitError } = await admin.rpc("clear_username_login_attempt", {
      p_fingerprint: fingerprint
    });
    if (clearLimitError) console.error("Could not clear successful username login limit:", clearLimitError.message);

    return jsonResponse({
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token
    });
  } catch (error) {
    console.error("Username login request failed:", error);
    return jsonResponse({ error: "Sign-in could not be completed. Try again." }, 400);
  }
});
