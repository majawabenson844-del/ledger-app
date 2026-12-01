import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Paynow } from "npm:paynow@2.2.2";

Deno.serve(async request => {
  if (request.method !== "POST" && request.method !== "GET") {
    return new Response("Method not allowed.", { status: 405 });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const integrationId = Deno.env.get("PAYNOW_INTEGRATION_ID");
  const integrationKey = Deno.env.get("PAYNOW_INTEGRATION_KEY");
  const reference = new URL(request.url).searchParams.get("reference");
  if (!supabaseUrl || !serviceRoleKey || !integrationId || !integrationKey || !reference) {
    return new Response("Payment notification is not configured.", { status: 400 });
  }

  try {
    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
    const { data: order, error: orderError } = await admin
      .from("payment_orders")
      .select("reference, poll_url, status")
      .eq("reference", reference)
      .maybeSingle();
    if (orderError) throw orderError;
    if (!order) return new Response("Unknown payment reference.", { status: 404 });
    if (order.status === "paid") return new Response("OK", { status: 200 });
    if (!order.poll_url) return new Response("Payment status is not available yet.", { status: 409 });

    const paynow = new Paynow(integrationId, integrationKey);
    const status = await paynow.pollTransaction(order.poll_url);
    if (status.paid()) {
      const { error: completionError } = await admin.rpc("complete_paynow_order", {
        p_reference: reference
      });
      if (completionError) throw completionError;
    }
    return new Response("OK", { status: 200 });
  } catch (error) {
    console.error("Paynow notification processing failed:", error);
    return new Response("Could not confirm payment.", { status: 500 });
  }
});
