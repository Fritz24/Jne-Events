import { createClient } from "@supabase/supabase-js";

export const config = {
  api: { bodyParser: true },
};

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  const { transactionId } = req.query;
  if (!transactionId) {
    return res.status(400).json({ message: "Missing transactionId parameter" });
  }

  const cleanEnvVar = (val) => {
    if (!val) return '';
    return val.replace(/^["']|["']$/g, '').trim();
  };

  const apiUser = cleanEnvVar(process.env.PAYUNIT_API_USER);
  const apiPassword = cleanEnvVar(process.env.PAYUNIT_API_PASSWORD);
  const apiKey = cleanEnvVar(process.env.PAYUNIT_API_KEY);
  const rawMode = cleanEnvVar(process.env.PAYUNIT_MODE || "test");
  const mode = rawMode === "sandbox" ? "test" : rawMode;

  if (!apiUser || !apiPassword || !apiKey) {
    return res.status(500).json({
      message: "Payunit credentials are not fully configured in environment variables.",
    });
  }

  const baseUrl = "https://gateway.payunit.net";
  const authHeader = `Basic ${Buffer.from(`${apiUser}:${apiPassword}`).toString("base64")}`;

  if (mode === "test" && transactionId && transactionId.endsWith("MOCK")) {
    return res.status(200).json({
      status: "SUCCESS",
      message: "Mock payment status verified",
      data: {
        status: "SUCCESS",
        transaction_status: "SUCCESS",
        transaction_id: transactionId
      }
    });
  }

  const RETRYABLE_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524]);
  const maxAttempts = 3;

  try {
    let upstream;
    let text = "";

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);

      try {
        upstream = await fetch(`${baseUrl}/api/gateway/paymentstatus/${encodeURIComponent(transactionId)}`, {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
            "Authorization": authHeader,
            "x-api-key": apiKey,
            "mode": mode
          },
          signal: controller.signal
        });
        clearTimeout(timeout);

        text = await upstream.text();
        if (RETRYABLE_STATUSES.has(upstream.status) && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 1000 * attempt));
          continue;
        }
        break;
      } catch (fetchErr) {
        clearTimeout(timeout);
        if (attempt < maxAttempts && fetchErr.name !== "AbortError") {
          await new Promise((r) => setTimeout(r, 1000 * attempt));
          continue;
        }
        throw fetchErr;
      }
    }

    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      const isHtml = /<!doctype|<html/i.test(text || "");
      data = {
        message: isHtml
          ? `PayUnit gateway temporarily unavailable (HTTP ${upstream.status}).`
          : (text || "Invalid response from Payunit paymentstatus"),
        status: "FAILED"
      };
    }

    // Server-side reconciliation: if PayUnit confirms SUCCESS, ensure Supabase booking is confirmed
    if (upstream.ok && data?.data?.transaction_status === "SUCCESS") {
      try {
        const supabaseUrl = cleanEnvVar(process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL);
        const supabaseKey =
          cleanEnvVar(process.env.SUPABASE_SERVICE_ROLE_KEY) ||
          cleanEnvVar(process.env.VITE_SUPABASE_SERVICE_ROLE_KEY) ||
          cleanEnvVar(process.env.VITE_SUPABASE_ANON_KEY);

        if (supabaseUrl && supabaseKey) {
          const supabase = createClient(supabaseUrl, supabaseKey);
          const { data: booking } = await supabase
            .from("jne_bookings")
            .select("id, status")
            .eq("ticket_id", transactionId)
            .maybeSingle();

          if (booking && booking.status !== "checked_in" && booking.status !== "confirmed") {
            await supabase
              .from("jne_bookings")
              .update({ status: "confirmed", failure_reason: null })
              .eq("id", booking.id);
          }
        }
      } catch (syncErr) {
        console.warn("PayUnit status server-side sync warning:", syncErr.message);
      }
    }

    return res.status(upstream.status).json(data);
  } catch (err) {
    console.error("Payunit paymentstatus error:", err);
    return res.status(502).json({ message: err.message || "Payunit proxy failed", status: "FAILED" });
  }
}
