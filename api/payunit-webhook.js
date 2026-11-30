import { createClient } from "@supabase/supabase-js";

export const config = {
  api: { bodyParser: true },
};

const cleanEnvVar = (val) => {
  if (!val) return "";
  return val.replace(/^["']|["']$/g, "").trim();
};

export default async function handler(req, res) {
  if (req.method !== "POST" && req.method !== "GET") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  let body = {};
  if (typeof req.body === "string") {
    try {
      body = JSON.parse(req.body);
    } catch {
      const params = new URLSearchParams(req.body);
      body = Object.fromEntries(params.entries());
    }
  } else if (req.body && typeof req.body === "object") {
    body = req.body;
  }

  const transactionId =
    body.transaction_id ||
    body.transactionId ||
    body.data?.transaction_id ||
    req.query?.transaction_id ||
    req.query?.transactionId;

  if (!transactionId) {
    return res.status(400).json({ message: "Missing transaction_id in webhook payload" });
  }

  const apiUser = cleanEnvVar(process.env.PAYUNIT_API_USER);
  const apiPassword = cleanEnvVar(process.env.PAYUNIT_API_PASSWORD);
  const apiKey = cleanEnvVar(process.env.PAYUNIT_API_KEY);
  const rawMode = cleanEnvVar(process.env.PAYUNIT_MODE || "test");
  const mode = rawMode === "sandbox" ? "test" : rawMode;

  const supabaseUrl = cleanEnvVar(process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL);
  const supabaseKey =
    cleanEnvVar(process.env.SUPABASE_SERVICE_ROLE_KEY) ||
    cleanEnvVar(process.env.VITE_SUPABASE_SERVICE_ROLE_KEY) ||
    cleanEnvVar(process.env.VITE_SUPABASE_ANON_KEY);

  if (!apiUser || !apiPassword || !apiKey || !supabaseUrl || !supabaseKey) {
    console.error("PayUnit webhook missing environment variables");
    return res.status(500).json({ message: "Webhook server configuration incomplete" });
  }

  try {
    // Always re-verify transaction status directly with PayUnit rather than trusting webhook payload alone
    const baseUrl = "https://gateway.payunit.net";
    const authHeader = `Basic ${Buffer.from(`${apiUser}:${apiPassword}`).toString("base64")}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const upstream = await fetch(
      `${baseUrl}/api/gateway/paymentstatus/${encodeURIComponent(transactionId)}`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          Authorization: authHeader,
          "x-api-key": apiKey,
          mode,
        },
        signal: controller.signal,
      }
    );

    clearTimeout(timeout);

    const text = await upstream.text();
    let verified;
    try {
      verified = text ? JSON.parse(text) : {};
    } catch {
      verified = {};
    }

    const payunitStatus = verified?.data?.transaction_status;
    const payunitMessage = verified?.data?.message || verified?.message || null;

    console.log("PayUnit Webhook Verified:", {
      transactionId,
      httpStatus: upstream.status,
      payunitStatus,
      payunitMessage,
    });

    const supabase = createClient(supabaseUrl, supabaseKey);

    const { data: booking, error: fetchError } = await supabase
      .from("jne_bookings")
      .select("id, status, ticket_id")
      .eq("ticket_id", transactionId)
      .maybeSingle();

    if (fetchError) {
      console.error("PayUnit webhook Supabase lookup error:", fetchError);
      return res.status(500).json({ message: "Database lookup failed" });
    }

    if (!booking) {
      return res.status(200).json({ received: true, matched: false, transactionId });
    }

    if (payunitStatus === "SUCCESS") {
      // Never downgrade checked_in; promote pending, failed, or cancelled to confirmed
      if (booking.status !== "checked_in" && booking.status !== "confirmed") {
        const { error: updateErr } = await supabase
          .from("jne_bookings")
          .update({ status: "confirmed", failure_reason: null })
          .eq("id", booking.id);

        if (updateErr) {
          console.error("PayUnit webhook confirm update error:", updateErr);
          return res.status(500).json({ message: "Failed to confirm booking" });
        }
      }
      return res.status(200).json({ received: true, status: "confirmed", transactionId });
    }

    if (payunitStatus === "FAILED" || payunitStatus === "CANCELLED") {
      // Only transition pending bookings to failed/cancelled; never downgrade confirmed or checked_in
      if (booking.status === "pending") {
        const nextStatus = payunitStatus === "CANCELLED" ? "cancelled" : "failed";
        const { error: updateErr } = await supabase
          .from("jne_bookings")
          .update({
            status: nextStatus,
            failure_reason: payunitMessage || "Transaction failed or was cancelled.",
          })
          .eq("id", booking.id);

        if (updateErr) {
          await supabase
            .from("jne_bookings")
            .update({ status: nextStatus })
            .eq("id", booking.id);
        }
      }
      return res.status(200).json({ received: true, status: payunitStatus, transactionId });
    }

    return res.status(200).json({
      received: true,
      status: payunitStatus || "PENDING",
      transactionId,
    });
  } catch (err) {
    console.error("PayUnit webhook error:", err);
    return res.status(502).json({ message: err.message || "Webhook verification failed" });
  }
}

