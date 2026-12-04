import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Paynow } from "npm:paynow@2.2.2";

const configuredAppUrl = Deno.env.get("APP_URL");
const corsHeaders = {
  "Access-Control-Allow-Origin": configuredAppUrl ? new URL(configuredAppUrl).origin : "null",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

const plans = {
  monthly: { amount: 3, label: "Monthly ledger subscription" },
  quarterly: { amount: 10, label: "Quarterly ledger subscription" },
  yearly: { amount: 20, label: "Annual ledger subscription" }
} as const;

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
  const integrationId = Deno.env.get("PAYNOW_INTEGRATION_ID");
  const integrationKey = Deno.env.get("PAYNOW_INTEGRATION_KEY");
  const appUrl = Deno.env.get("APP_URL");
  if (!supabaseUrl || !anonKey || !serviceRoleKey || !integrationId || !integrationKey || !appUrl) {
    return jsonResponse({ error: "Paynow checkout is not configured yet." }, 503);
  }

  try {
    const authorization = request.headers.get("Authorization");
    if (!authorization) return jsonResponse({ error: "Sign in is required." }, 401);

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { autoRefreshToken: false, persistSession: false }
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return jsonResponse({ error: "Sign in is required." }, 401);
    if (!userData.user.email || !userData.user.email_confirmed_at) {
      return jsonResponse({ error: "Confirm your account email before paying." }, 403);
    }

    const body = await request.json();
    const planName = body?.plan as keyof typeof plans;
    const plan = plans[planName];
    if (!plan) return jsonResponse({ error: "Choose a valid subscription plan." }, 400);

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
    const pendingSince = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const { count, error: pendingError } = await admin
      .from("payment_orders")
      .select("reference", { count: "exact", head: true })
      .eq("user_id", userData.user.id)
      .eq("status", "pending")
      .gt("created_at", pendingSince);
    if (pendingError) throw pendingError;
    if ((count ?? 0) >= 5) {
      return jsonResponse({ error: "Too many pending checkouts. Wait for one to finish before starting another." }, 429);
    }

    const reference = `LEDGER-${crypto.randomUUID()}`;
    const { error: orderError } = await admin.from("payment_orders").insert({
      reference,
      user_id: userData.user.id,
      plan: planName,
      amount: plan.amount
    });
    if (orderError) throw new Error(`Could not create payment order: ${orderError.message}`);

    const paynow = new Paynow(integrationId, integrationKey);
    paynow.resultUrl = `${supabaseUrl}/functions/v1/paynow-notify?reference=${encodeURIComponent(reference)}`;
    paynow.returnUrl = `${appUrl.replace(/\/+$/, "")}/?payment=returned`;
    const payment = paynow.createPayment(reference, userData.user.email);
    payment.add(plan.label, plan.amount);

    let result;
    try {
      result = await paynow.send(payment);
    } catch (error) {
      console.error("Paynow checkout request failed:", error);
      const { error: cleanupError } = await admin.from("payment_orders").delete().eq("reference", reference);
      if (cleanupError) console.error("Could not remove failed payment order:", cleanupError);
      return jsonResponse({
        error: "Could not connect to Paynow to start checkout. No payment link was returned. Please try again later."
      }, 502);
    }

    if (!result) {
      const { error: cleanupError } = await admin.from("payment_orders").delete().eq("reference", reference);
      if (cleanupError) console.error("Could not remove failed payment order:", cleanupError);
      return jsonResponse({
        error: "Paynow did not return a checkout response. No payment link was created. Please try again later."
      }, 502);
    }

    if (!result.success || !result.redirectUrl || !result.pollUrl) {
      const { error: cleanupError } = await admin.from("payment_orders").delete().eq("reference", reference);
      if (cleanupError) console.error("Could not remove failed payment order:", cleanupError);
      return jsonResponse({ error: result.error || "Paynow could not start the payment." }, 502);
    }

    const { error: pollUrlError } = await admin
      .from("payment_orders")
      .update({ poll_url: result.pollUrl })
      .eq("reference", reference);
    if (pollUrlError) throw new Error(`Could not save payment status details: ${pollUrlError.message}`);

    return jsonResponse({ redirectUrl: result.redirectUrl });
  } catch (error) {
    console.error("Paynow checkout failed:", error);
    return jsonResponse({ error: "Could not start payment. Please try again or contact support." }, 502);
  }
});
