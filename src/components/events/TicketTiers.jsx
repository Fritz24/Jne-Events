import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Headphones, Armchair, Cookie, Coffee, Plus, Minus, Loader2, Utensils, GlassWater, Check, ArrowRight, X, ShoppingCart, ArrowLeft, Lock } from "lucide-react";
import { formatLocalizedDate, getLocalizedEventField } from "@/lib/localize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import { logAnalyticsEvent } from "../../utils/analytics";
import { initializePayment, makeDirectPayment, checkTransactionStatus, formatPayunitError, getPayunitErrorChecklist, sanitizeRawPayunitMessage, normalizeCameroonPhone, detectCameroonGateway } from "@/lib/payunit";
import { useLocalized } from "@/lib/LanguageContext";
import GuestTicket from "./GuestTicket";
import VerticalTicket from "./VerticalTicket";
import { useAuth } from "@/lib/AuthContext";
import { saveLocalTicket } from "@/lib/tickets";
import { remainingSlots, tierSlotCount } from "@/utils/ticketCount";

export default function TicketTiers({
  event,
  compact = false,
  showMobileMoney = false,
  isUnavailable = false,
  unavailableReason = "",
  unavailableLabel = "",
  remainingCount = null,
}) {
  const queryClient = useQueryClient();
  const { t, lang, translate } = useLocalized();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin" || showMobileMoney;
  const eventTitle = getLocalizedEventField(event, "title", lang);
  const whatsappBase = event?.whatsapp_number?.replace(/[^0-9]/g, "") || "237681770020";
  const currency = event?.currency || "XAF";
  const dateStr = event?.date ? formatLocalizedDate(event.date, "EEEE, MMMM d, yyyy · HH:mm", lang) : "";

  // Modal Open State & Steps
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [checkoutStep, setCheckoutStep] = useState("select"); // "select", "billing", "polling", "success"

  // Payment Flow Setting
  const { data: paymentFlow = "redirect" } = useQuery({
    queryKey: ["payment_flow"],
    queryFn: async () => {
      const { data } = await supabase
        .from('jne_settings')
        .select('value')
        .eq('key', 'payment_flow')
        .maybeSingle();
      return data?.value || "redirect";
    }
  });

  // Dynamic Add-ons from DB
  const { data: dynamicAddons = [] } = useQuery({
    queryKey: ["shop_items_available", event?.id, event?.type],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('jne_shop_items')
        .select('*')
        .eq('available', true);
      if (error) throw error;

      const norm = (str) => (str || "").toLowerCase().trim().replace(/_+$/, "").replace(/[^a-z0-9]/g, "");
      const evTypeNorm = norm(event?.type);

      return (data || [])
        .filter(item => {
          if (!item.applicable_event_types || item.applicable_event_types.length === 0) return true;
          return item.applicable_event_types.some(t => {
            const tNorm = norm(t);
            return (
              tNorm === evTypeNorm ||
              t === event?.type ||
              (tNorm.includes("movie") && (evTypeNorm.includes("movie") || (event?.title || "").toLowerCase().includes("movie"))) ||
              (tNorm.includes("music") && (evTypeNorm.includes("music") || (event?.title || "").toLowerCase().includes("music")))
            );
          });
        })
        .map(item => ({
          id: item.id,
          name: item.name,
          price: item.price,
          category: item.category
        }));
    }
  });

  const tiers = event?.ticket_tiers?.length
    ? event.ticket_tiers
    : event?.price
      ? [{ label: t.standardTicket, price: event.price, description: "" }]
      : [];

  const [quantities, setQuantities] = useState(() =>
    Object.fromEntries(tiers.map((_, i) => [i, 0]))
  );
  const [addonQty, setAddonQty] = useState({});

  // Mobile Money Payment State
  const [phoneNumber, setPhoneNumber] = useState("");
  const [selectedGateway, setSelectedGateway] = useState(""); // "CM_MTNMOMO" | "CM_ORANGE"
  const [attendeeName, setAttendeeName] = useState("");
  const [payState, setPayState] = useState("idle"); // idle, processing, polling, awaiting_confirmation, success, error
  const [payError, setPayError] = useState("");
  const [payErrorRaw, setPayErrorRaw] = useState("");
  const [invalidField, setInvalidField] = useState(""); // "" | "name" | "gateway" | "phone"
  const [statusNotice, setStatusNotice] = useState("");
  const [isCheckingStatus, setIsCheckingStatus] = useState(false);
  const [finalTicket, setFinalTicket] = useState(null);
  const [finalBooking, setFinalBooking] = useState(null);
  const pollingIntervalRef = useRef(null);
  const pollingActiveRef = useRef(false);
  const pollingCleanupRef = useRef(null);
  const nameInputRef = useRef(null);
  const gatewaySectionRef = useRef(null);
  const phoneInputRef = useRef(null);

  const stopPolling = () => {
    pollingActiveRef.current = false;
    if (pollingIntervalRef.current) {
      clearTimeout(pollingIntervalRef.current);
      pollingIntervalRef.current = null;
    }
    if (pollingCleanupRef.current) {
      pollingCleanupRef.current();
      pollingCleanupRef.current = null;
    }
  };

  // Cleanup polling on unmount
  useEffect(() => {
    return () => {
      stopPolling();
    };
  }, []);

  // Check for recent in-progress transaction or returning query params
  useEffect(() => {
    if (!event?.id) return;

    // 1. Recover recent in-progress transaction from localStorage (within 45 minutes)
    try {
      const pendingRaw = localStorage.getItem("jne_pending_transaction");
      if (pendingRaw) {
        const pending = JSON.parse(pendingRaw);
        const isRecent = pending.timestamp && (Date.now() - pending.timestamp < 45 * 60 * 1000);
        if (isRecent && pending.eventId === event.id && pending.bookingId) {
          setIsModalOpen(true);
          if (pending.attendeeName) setAttendeeName(pending.attendeeName);
          if (pending.phone) setPhoneNumber(pending.phone);
          if (pending.gateway) setSelectedGateway(pending.gateway);
          if (pending.quantities) setQuantities(pending.quantities);
          setPayState("polling");
          setCheckoutStep("polling");

          supabase
            .from('jne_bookings')
            .select('*')
            .eq('id', pending.bookingId)
            .single()
            .then(async ({ data: booking }) => {
              if (!booking) return;
              setFinalBooking(booking);
              if (booking.status === "confirmed" || booking.status === "checked_in") {
                saveLocalTicket(booking, event);
                setFinalTicket(booking.ticket_id);
                setPayState("success");
                setCheckoutStep("success");
                try { localStorage.removeItem("jne_pending_transaction"); } catch (e) {}
              } else if (booking.status === "pending") {
                pollTransaction(booking.ticket_id, booking.id, booking.ticket_id);
              } else {
                // If marked failed in DB, verify with PayUnit first in case payment actually succeeded
                try {
                  const statusData = await checkTransactionStatus(booking.ticket_id);
                  if (statusData.transaction_status === "SUCCESS") {
                    await supabase.from('jne_bookings').update({ status: 'confirmed', failure_reason: null }).eq('id', booking.id);
                    saveLocalTicket(booking, event);
                    setFinalTicket(booking.ticket_id);
                    setPayState("success");
                    setCheckoutStep("success");
                    try { localStorage.removeItem("jne_pending_transaction"); } catch (e) {}
                    return;
                  }
                } catch (stErr) {}

                setPayState("error");
                setCheckoutStep("billing");
                setPayError(formatPayunitError(booking.failure_reason || t.transactionFailed || "Transaction failed.", { lang }));
              }
            });
        } else if (!isRecent) {
          try { localStorage.removeItem("jne_pending_transaction"); } catch (e) {}
        }
      }
    } catch (e) {
      console.error("Error checking pending transaction:", e);
    }

    // 2. Listen to returning transaction query parameters from Payunit hosted pages
    const urlParams = new URLSearchParams(window.location.search);
    const txId = urlParams.get("transaction_id");
    const bkId = urlParams.get("booking_id");
    
    if (txId && bkId) {
      // Clean query parameters from URL to avoid re-triggering on page refresh
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete("transaction_id");
      cleanUrl.searchParams.delete("booking_id");
      window.history.replaceState({}, document.title, cleanUrl.toString());

      const checkBookingOnMount = async () => {
        try {
          const { data: booking, error } = await supabase
            .from('jne_bookings')
            .select('*')
            .eq('id', bkId)
            .single();

          if (error || !booking) return;

          setIsModalOpen(true);
          setFinalBooking(booking);

          if (booking.status === "confirmed" || booking.status === "checked_in") {
            saveLocalTicket(booking, event);
            setPayState("success");
            setCheckoutStep("success");
            setFinalTicket(booking.ticket_id);
            try { localStorage.removeItem("jne_pending_transaction"); } catch (e) {}
          } else if (booking.status === "pending") {
            setPayState("polling");
            setCheckoutStep("polling");
            pollTransaction(booking.ticket_id, booking.id, booking.ticket_id);
          } else {
            // Verify with PayUnit before showing failure in case payment succeeded after timeout
            try {
              const statusData = await checkTransactionStatus(booking.ticket_id);
              if (statusData?.transaction_status === "SUCCESS") {
                await confirmPaidBooking(booking.id, booking.ticket_id);
                return;
              }
            } catch (stErr) {}

            setPayState("error");
            setCheckoutStep("billing");
            setPayError(formatPayunitError(booking.failure_reason || t.transactionFailed || "Transaction failed.", { lang }));
            try { localStorage.removeItem("jne_pending_transaction"); } catch (e) {}
          }
        } catch (err) {
          console.error("Error checking transaction return parameters:", err);
        }
      };

      checkBookingOnMount();
    }
  }, [event?.id]);

  const eventBlocked =
    isUnavailable ||
    event?.status === "sold_out" ||
    event?.status === "cancelled" ||
    event?.status === "completed" ||
    remainingCount === 0;

  const effectiveUnavailableReason =
    unavailableReason ||
    (remainingCount === 0 || event?.status === "sold_out" ? "sold_out" : event?.status || "sold_out");

  const effectiveUnavailableLabel =
    unavailableLabel ||
    (effectiveUnavailableReason === "cancelled"
      ? (t.cancelled || "Cancelled")
      : effectiveUnavailableReason === "completed"
        ? (t.completed || "Completed")
        : (t.soldOut || "Sold Out"));

  const unavailableSubtext =
    effectiveUnavailableReason === "cancelled"
      ? (lang === "fr"
          ? "Cet événement a été annulé et les réservations sont fermées."
          : "This event has been cancelled and bookings are closed.")
      : effectiveUnavailableReason === "completed"
        ? (lang === "fr"
            ? "Cet événement est terminé."
            : "This event has already taken place.")
        : (lang === "fr"
            ? "Toutes les places pour cet événement ont été réservées. Restez connecté pour les prochaines dates."
            : "All tickets for this event have been claimed. Stay tuned for our next dates.");

  if (!tiers.length && !eventBlocked) return null;

  const selectedSlots = tiers.reduce(
    (sum, tier, i) => sum + (quantities[i] || 0) * tierSlotCount(tier.label),
    0
  );

  const canAddTier = (index) => {
    if (eventBlocked) return false;
    if (remainingCount === null || remainingCount === undefined) return true;
    const perTicketSlots = tierSlotCount(tiers[index]?.label || "");
    return selectedSlots + perTicketSlots <= remainingCount;
  };

  const setQty = (index, delta) => {
    if (delta > 0 && !canAddTier(index)) return;
    setQuantities(prev => ({
      ...prev,
      [index]: Math.max(0, (prev[index] || 0) + delta),
    }));
  };

  const setAddon = (key, delta) => {
    setAddonQty(prev => ({ ...prev, [key]: Math.max(0, (prev[key] || 0) + delta) }));
  };

  const totalTickets = Object.values(quantities).reduce((s, q) => s + q, 0);
  const ticketPrice = tiers.reduce((s, tier, i) => s + (quantities[i] || 0) * (tier.price || 0), 0);

  const addonPrice = tiers.reduce((s, _, i) =>
    s + dynamicAddons.reduce((as, a) => as + (addonQty[`${i}_${a.id}`] || 0) * a.price, 0), 0);

  const subtotal = ticketPrice + addonPrice;
  // 5% transaction fee on ticket purchases (industry-standard processing fee, displaying amount only)
  const serviceFee = subtotal > 0 ? Math.round(subtotal * 0.05) : 0;
  const totalPrice = subtotal + serviceFee;

  // Process Payment via Payunit
  const handlePayment = async ({ forceHostedRedirect = false } = {}) => {
    if (payState === "processing") return;

    if (!attendeeName.trim()) {
      setInvalidField("name");
      setPayState("idle");
      setPayError(t.enterName || "Please enter the primary attendee's full name.");
      nameInputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      nameInputRef.current?.focus();
      return;
    }
    if (totalPrice > 0 && !forceHostedRedirect && !selectedGateway) {
      setInvalidField("gateway");
      setPayState("idle");
      setPayError(
        lang === "fr"
          ? "Veuillez choisir un mode de paiement (MTN MoMo, Orange Money ou Carte bancaire)."
          : "Please select a payment method (MTN MoMo, Orange Money, or Credit Card)."
      );
      gatewaySectionRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }

    const formattedPhone = normalizeCameroonPhone(phoneNumber);
    if (totalPrice > 0 && !forceHostedRedirect && selectedGateway !== "CARD") {
      if (!formattedPhone) {
        setInvalidField("phone");
        setPayState("idle");
        setPayError(t.enterMobileMoney || "Please enter a Mobile Money phone number.");
        phoneInputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
        phoneInputRef.current?.focus();
        return;
      }
      if (!/^6\d{8}$/.test(formattedPhone)) {
        setInvalidField("phone");
        setPayState("idle");
        setPayError(
          lang === "fr"
            ? "Veuillez entrer un numéro camerounais valide à 9 chiffres (ex. 694 630 503)."
            : "Please enter a valid 9-digit Cameroon Mobile Money number (e.g. 694 630 503)."
        );
        phoneInputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
        phoneInputRef.current?.focus();
        return;
      }
    }
    
    setInvalidField("");
    setPayError("");
    setPayErrorRaw("");
    setPayState("processing");

    let createdBookingId = null;
    let createdTicketId = null;
    try {
      // Live capacity & status re-check before creating any booking or initializing payment
      const requestedSlots = tiers.reduce(
        (sum, tier, i) => sum + (quantities[i] || 0) * tierSlotCount(tier.label),
        0
      );

      const [{ data: freshEvent }, { data: freshBookings }] = await Promise.all([
        supabase
          .from('jne_events')
          .select('status, capacity')
          .eq('id', event.id)
          .maybeSingle(),
        supabase
          .from('jne_bookings')
          .select('id, tier_label, status')
          .eq('event_id', event.id)
          .not('status', 'in', '("cancelled","failed")')
          .limit(2000),
      ]);

      const liveStatus = freshEvent?.status || event.status;
      const liveCapacity = freshEvent?.capacity || event.capacity || 50;
      const liveRemaining = remainingSlots(freshBookings || [], liveCapacity);

      if (
        liveStatus === "sold_out" ||
        liveStatus === "cancelled" ||
        liveStatus === "completed" ||
        liveRemaining <= 0
      ) {
        queryClient.invalidateQueries({ queryKey: ["bookings", event.id] });
        queryClient.invalidateQueries({ queryKey: ["event_slot_bookings"] });
        setPayState("error");
        setPayError(
          liveStatus === "cancelled"
            ? (lang === "fr" ? "Cet événement a été annulé." : "This event has been cancelled.")
            : liveStatus === "completed"
              ? (lang === "fr" ? "Cet événement est terminé." : "This event has already ended.")
              : (lang === "fr" ? "Désolé, cet événement est maintenant complet." : "Sorry, this event is now sold out.")
        );
        return;
      }

      if (requestedSlots > liveRemaining) {
        queryClient.invalidateQueries({ queryKey: ["bookings", event.id] });
        queryClient.invalidateQueries({ queryKey: ["event_slot_bookings"] });
        setPayState("error");
        setPayError(
          lang === "fr"
            ? `Il ne reste que ${liveRemaining} place(s) disponible(s) pour cet événement. Veuillez réduire votre quantité.`
            : `Only ${liveRemaining} slot${liveRemaining === 1 ? "" : "s"} left for this event. Please reduce your ticket quantity.`
        );
        return;
      }

      // Build a multi-tier display string (e.g. "2x Standard, 1x VIP")
      const tierLabel = tiers
        .map((tier, i) => quantities[i] > 0 ? `${quantities[i]}x ${tier.label}` : null)
        .filter(Boolean)
        .join(", ");

      const ticketIdStr = `JNE${Math.floor(Date.now() / 1000)}${Math.floor(Math.random() * 9000 + 1000)}`;

      // Free Ticket Flow (price is 0)
      if (totalPrice === 0) {
        const insertPayload = {
           event_id: event.id,
           event_title: event.title,
           user_id: user?.id || null,
           tier_label: tierLabel || "Free Ticket",
           tier_price: 0,
           attendee_name: attendeeName.trim(),
           status: "confirmed",
           ticket_id: ticketIdStr,
           phone: "N/A",
           payment_method: "FREE"
        };

        let booking;
        const { data: resData, error: dbError } = await supabase
          .from('jne_bookings')
          .insert([insertPayload])
          .select()
          .single();

        if (dbError) {
          // Fallback if phone/payment_method columns are not present in supabase table schema yet
          const { phone, payment_method, ...fallbackPayload } = insertPayload;
          const { data: fbData, error: fbError } = await supabase
            .from('jne_bookings')
            .insert([fallbackPayload])
            .select()
            .single();
          if (fbError) throw fbError;
          booking = fbData;
        } else {
          booking = resData;
        }

        saveLocalTicket({
          ticket_id: booking.ticket_id,
          event_id: event.id,
          event_title: event.title,
          tier_label: tierLabel || "Free Ticket",
          tier_price: 0,
          attendee_name: attendeeName.trim(),
          status: "confirmed",
          event_snapshot: event,
          currency: event?.currency || "XAF"
        });

        setFinalBooking(booking);
        setPayState("confirmed");
        setCheckoutStep("success");
        queryClient.invalidateQueries({ queryKey: ["bookings", event.id] });
        queryClient.invalidateQueries({ queryKey: ["event_slot_bookings"] });
        return;
      }

      const generatedTicketId = (() => {
        const clean = (phoneNumber || "").replace(/[^0-9]/g, "");
        const isMockPhone = clean ? (clean.endsWith("0000") || clean.startsWith("600") || clean.startsWith("237600")) : false;
        const baseId = `JNE${Math.floor(Date.now() / 1000)}${Math.floor(Math.random() * 9000 + 1000)}`;
        return isMockPhone ? `${baseId}MOCK` : baseId;
      })();

      const insertPayload = {
         event_id: event.id,
         event_title: event.title,
         user_id: user?.id || null,
         tier_label: tierLabel,
         tier_price: totalPrice,
         attendee_name: attendeeName.trim(),
         status: "pending",
         ticket_id: generatedTicketId,
         phone: formattedPhone || phoneNumber.trim() || null,
         payment_method: forceHostedRedirect ? (selectedGateway || "ONLINE") : selectedGateway
      };

      let booking;
      const { data: resData, error: dbError } = await supabase
        .from('jne_bookings')
        .insert([insertPayload])
        .select()
        .single();

      if (dbError) {
        const isMissingColumn = (dbError.message || "").toLowerCase().includes("column");
        const retryPayload = isMissingColumn
          ? (({ phone, payment_method, ...rest }) => rest)(insertPayload)
          : insertPayload;
        const { data: fbData, error: fbError } = await supabase
          .from('jne_bookings')
          .insert([retryPayload])
          .select()
          .single();
        if (fbError) throw fbError;
        booking = fbData;
      } else {
        booking = resData;
      }

      createdBookingId = booking.id;
      createdTicketId = booking.ticket_id;
      setFinalBooking(booking);

      // Save pending transaction to localStorage so refreshes and network drops recover automatically
      try {
        localStorage.setItem("jne_pending_transaction", JSON.stringify({
          bookingId: booking.id,
          ticketId: booking.ticket_id,
          eventId: event.id,
          eventTitle: event.title,
          attendeeName: attendeeName.trim(),
          phone: phoneNumber.trim(),
          gateway: selectedGateway,
          totalPrice,
          timestamp: Date.now()
        }));
      } catch (storageErr) {
        console.warn("Could not save pending transaction:", storageErr);
      }

      // Create return URL & server-to-server webhook URL
      const returnUrl = new URL(window.location.href);
      returnUrl.searchParams.set("transaction_id", booking.ticket_id);
      returnUrl.searchParams.set("booking_id", booking.id);
      
      let returnUrlStr = "";
      let notifyUrlStr = "";
      if (returnUrl.hostname === "localhost" || returnUrl.hostname === "127.0.0.1") {
        returnUrl.protocol = "https:";
        returnUrl.hostname = "jneevents.bookontransapp.com";
        returnUrl.port = "";
        returnUrlStr = returnUrl.toString();
        notifyUrlStr = "https://jneevents.bookontransapp.com/api/payunit-webhook";
      } else {
        returnUrl.protocol = "https:";
        returnUrlStr = returnUrl.toString();
        notifyUrlStr = `${returnUrl.origin}/api/payunit-webhook`;
      }
      
      // Step 1: Initialize transaction - registers transaction under our custom ID
      const initResult = await initializePayment(totalPrice, booking.ticket_id, returnUrlStr, notifyUrlStr);

      if (forceHostedRedirect || selectedGateway === "CARD") {
        // Redirect to PayUnit's secure hosted payment page (supports Card, MTN MoMo & Orange Money)
        window.location.href = initResult.transactionUrl;
        return;
      }

      // Step 2: Push direct MoMo using the SAME custom transaction ID
      try {
        await makeDirectPayment(totalPrice, booking.ticket_id, formattedPhone, returnUrlStr, selectedGateway, notifyUrlStr);
        setStatusNotice("");
        setPayState("polling");
        setCheckoutStep("polling");
        pollTransaction(booking.ticket_id, booking.id, booking.ticket_id);
      } catch (directErr) {
        console.warn("Direct MoMo push returned error or timed out:", directErr);
        // CRITICAL FIX: If the mobile money push timed out or threw network error (e.g. "Load failed" on Safari),
        // the push was almost certainly already dispatched to the phone by PayUnit / telco!
        // DO NOT mark the booking as failed! Instead, transition to polling mode to verify status.
        const errMsg = (directErr?.message || "").toLowerCase();
        const isHardGatewayDown = errMsg.includes("temporarily unavailable") || errMsg.includes("521");
        const isNetworkOrTimeout = !isHardGatewayDown && (!errMsg || 
          errMsg.includes("load failed") || 
          errMsg.includes("fetch") || 
          errMsg.includes("timeout") || 
          errMsg.includes("network") || 
          errMsg.includes("504") || 
          errMsg.includes("gateway") ||
          errMsg.includes("pending"));

        if (isNetworkOrTimeout) {
          setPayState("polling");
          setCheckoutStep("polling");
          pollTransaction(booking.ticket_id, booking.id, booking.ticket_id);
          return;
        }
        throw directErr;
      }

    } catch (err) {
      console.error("Payment error:", err);

      let resolvedReason = sanitizeRawPayunitMessage(err?.message || "Payment initialization failed.");

      // When PayUnit makepayment returns a vague rejection (e.g. "Payment request failed."),
      // check paymentstatus once to capture the real operator reason (e.g. insufficient balance)
      // or recover if the payment actually succeeded.
      if (createdBookingId && createdTicketId && resolvedReason.toLowerCase().includes("payment request failed")) {
        try {
          const statusData = await checkTransactionStatus(createdTicketId);
          if (statusData?.transaction_status === "SUCCESS") {
            await confirmPaidBooking(createdBookingId, createdTicketId);
            return;
          }
          if (statusData?.message) {
            resolvedReason = sanitizeRawPayunitMessage(statusData.message);
          }
        } catch (detailErr) {
          console.warn("Could not fetch detailed failure reason from PayUnit:", detailErr);
        }
      }

      if (createdBookingId) {
        const updatePayload = { 
          status: 'failed',
          failure_reason: resolvedReason
        };
        const { error: dbErr } = await supabase.from('jne_bookings').update(updatePayload).eq('id', createdBookingId);
        if (dbErr) {
          // Fallback if column does not exist
          await supabase.from('jne_bookings').update({ status: 'failed' }).eq('id', createdBookingId);
        }
      }
      try { localStorage.removeItem("jne_pending_transaction"); } catch (e) {}

      setPayErrorRaw(resolvedReason);
      setPayError(formatPayunitError(resolvedReason || t.paymentError || "Payment initialization failed.", { lang }));
      setPayState("error");
    }
  };

  const confirmPaidBooking = async (bookingId, ticketId) => {
    stopPolling();
    try { localStorage.removeItem("jne_pending_transaction"); } catch (e) {}

    await supabase.from('jne_bookings').update({ status: 'confirmed', failure_reason: null }).eq('id', bookingId);

    const { data: updatedBooking } = await supabase
      .from('jne_bookings')
      .select('*')
      .eq('id', bookingId)
      .single();

    if (updatedBooking) {
      saveLocalTicket(updatedBooking, event);
      setFinalBooking(updatedBooking);
    }

    setFinalTicket(ticketId);
    setStatusNotice("");
    setPayError("");
    setPayState("success");
    setCheckoutStep("success");
    queryClient.invalidateQueries({ queryKey: ["bookings", event.id] });
    queryClient.invalidateQueries({ queryKey: ["event_slot_bookings"] });
    logAnalyticsEvent("ticket_purchased", event.id, event.title);
  };

  const pollTransaction = (reference, bookingId, ticketId) => {
    stopPolling();
    pollingActiveRef.current = true;

    const maxDurationMs = 5 * 60 * 1000; // 5 minutes active polling window
    const pollDelayMs = 4000;
    const startedAt = Date.now();
    let inFlight = false;

    const runCheck = async () => {
      if (!pollingActiveRef.current || inFlight) return;
      inFlight = true;

      try {
        const statusData = await checkTransactionStatus(reference);
        if (!pollingActiveRef.current) return;

        if (statusData?.transaction_status === "SUCCESS") {
          await confirmPaidBooking(bookingId, ticketId);
          return;
        }

        if (statusData?.transaction_status === "FAILED" || statusData?.transaction_status === "CANCELLED") {
          stopPolling();
          try { localStorage.removeItem("jne_pending_transaction"); } catch (e) {}

          const nextStatus = statusData.transaction_status === "CANCELLED" ? "cancelled" : "failed";
          const rawReason = sanitizeRawPayunitMessage(statusData.message || "Transaction failed or was cancelled.");
          const updatePayload = {
            status: nextStatus,
            failure_reason: rawReason
          };
          const { error: dbErr } = await supabase.from('jne_bookings').update(updatePayload).eq('id', bookingId);
          if (dbErr) {
            await supabase.from('jne_bookings').update({ status: nextStatus }).eq('id', bookingId);
          }
          setStatusNotice("");
          setPayErrorRaw(rawReason);
          setPayError(formatPayunitError(rawReason || t.transactionFailed, { lang }));
          setPayState("error");
          setCheckoutStep("billing");
          return;
        }
      } catch (err) {
        console.error("Polling error:", err);
      } finally {
        inFlight = false;
      }

      if (!pollingActiveRef.current) return;

      if (Date.now() - startedAt >= maxDurationMs) {
        // IMPORTANT: Do NOT mark a still-PENDING transaction as failed in the database!
        // Mobile money confirmations (especially Orange Money / MTN MoMo) can settle after several minutes.
        // Keep booking as 'pending' and keep localStorage recovery intact so webhook / manual check / My Tickets can confirm it.
        stopPolling();
        setPayState("awaiting_confirmation");
        setStatusNotice(
          "Still waiting for confirmation from Mobile Money. If you already approved the prompt on your phone, tap 'Check Payment Status' below or retrieve your ticket anytime in 'My Tickets' — please do not pay twice."
        );
        return;
      }

      pollingIntervalRef.current = setTimeout(runCheck, pollDelayMs);
    };

    // Immediately re-check when customer returns from USSD dialer / backgrounded app
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && pollingActiveRef.current && !inFlight) {
        if (pollingIntervalRef.current) clearTimeout(pollingIntervalRef.current);
        runCheck();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    pollingCleanupRef.current = () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };

    // Start first check after short delay
    pollingIntervalRef.current = setTimeout(runCheck, 3000);
  };

  const handleManualVerify = async () => {
    if (!finalBooking?.ticket_id || isCheckingStatus) return;
    setIsCheckingStatus(true);
    setStatusNotice("");
    try {
      const statusData = await checkTransactionStatus(finalBooking.ticket_id);
      if (statusData?.transaction_status === "SUCCESS") {
        await confirmPaidBooking(finalBooking.id, finalBooking.ticket_id);
        return;
      }
      if (statusData?.transaction_status === "FAILED" || statusData?.transaction_status === "CANCELLED") {
        stopPolling();
        try { localStorage.removeItem("jne_pending_transaction"); } catch (e) {}
        const nextStatus = statusData.transaction_status === "CANCELLED" ? "cancelled" : "failed";
        const rawReason = sanitizeRawPayunitMessage(statusData.message || "Transaction failed or was cancelled.");
        const { error: dbErr } = await supabase
          .from('jne_bookings')
          .update({
            status: nextStatus,
            failure_reason: rawReason,
          })
          .eq('id', finalBooking.id);
        if (dbErr) {
          await supabase.from('jne_bookings').update({ status: nextStatus }).eq('id', finalBooking.id);
        }
        setPayErrorRaw(rawReason);
        setPayError(formatPayunitError(rawReason || t.transactionFailed, { lang }));
        setPayState("error");
        setCheckoutStep("billing");
        return;
      }
      setStatusNotice(
        "Payment is still being processed by your mobile money provider. Please wait a moment and tap 'Check Payment Status' again, or check 'My Tickets' with your phone number."
      );
    } catch (err) {
      console.error("Manual status check error:", err);
      setStatusNotice("Could not reach the payment gateway right now. Please tap 'Check Payment Status' again in a few seconds.");
    } finally {
      setIsCheckingStatus(false);
    }
  };

  const handleCancelPayment = async () => {
    stopPolling();

    // Always check PayUnit one last time before cancelling so a completed payment is never overwritten
    if (finalBooking?.id && finalBooking?.ticket_id) {
      setIsCheckingStatus(true);
      try {
        const statusData = await checkTransactionStatus(finalBooking.ticket_id);
        if (statusData?.transaction_status === "SUCCESS") {
          setIsCheckingStatus(false);
          await confirmPaidBooking(finalBooking.id, finalBooking.ticket_id);
          return;
        }
        if (statusData?.transaction_status === "FAILED" || statusData?.transaction_status === "CANCELLED") {
          try { localStorage.removeItem("jne_pending_transaction"); } catch (e) {}
          await supabase.from('jne_bookings').update({ status: 'cancelled' }).eq('id', finalBooking.id);
        } else {
          // Still PENDING on PayUnit: leave booking as pending in DB so webhook or My Tickets can still recover it if user approved PIN
          setPayError("If you already entered your PIN on your phone, please check 'My Tickets' with your phone number before trying to pay again.");
        }
      } catch (checkErr) {
        console.error("Status check before cancel failed:", checkErr);
      } finally {
        setIsCheckingStatus(false);
      }
    }

    setStatusNotice("");
    setPayState("idle");
    setCheckoutStep("billing");
  };

  const buildWhatsAppMessage = () => {
    const ticketLines = tiers
      .map((tier, i) => {
        if (!(quantities[i] > 0)) return null;

        const included = [];
        if (tier.headphones_included) included.push(`${t.headphones} 🎧`);
        if (tier.seat_included) included.push(`${t.seatBlanket} 💺`);
        if (tier.snack_included) included.push(`${t.popcornSnack} 🍿`);
        if (tier.drink_included) included.push(`${t.drink} 🥤`);

        if (tier.inclusions) {
          tier.inclusions.forEach(inc => {
            if (tier.headphones_included && inc === "Headphones") return;
            if (tier.seat_included && inc === "Seat / Blanket") return;
            if (tier.snack_included && inc === "Popcorn / Snack") return;
            if (tier.drink_included && inc === "Drink") return;
            included.push(`${translate(inc)} ✅`);
          });
        }

        const tierName = translate(tier.label);
        let line = `• ${quantities[i]}x ${tierName} @ ${(tier.price || 0).toLocaleString()} ${currency} = ${(quantities[i] * tier.price).toLocaleString()} ${currency}`;
        if (included.length > 0) {
          line += `\n  (${t.whatsappIncludes} ${included.join(", ")})`;
        }
        return line;
      })
      .filter(Boolean);

    const addonLines = tiers.flatMap((tier, i) => {
      if (!quantities[i]) return [];
      const tierName = translate(tier.label);
      return dynamicAddons
        .filter(a => addonQty[`${i}_${a.id}`] > 0)
        .map(a => `  ↳ ${addonQty[`${i}_${a.id}`]}x ${translate(a.name)} (${tierName}) = ${(addonQty[`${i}_${a.id}`] * a.price).toLocaleString()} ${currency}`);
    });

    const sections = [...ticketLines];
    if (addonLines.length) {
      sections.push("", t.whatsappExtras, ...addonLines);
    }
    if (serviceFee > 0) {
      sections.push(`• ${t.serviceFee || "Processing Fee"}: ${serviceFee.toLocaleString()} ${currency}`);
    }

    const timeStr = event?.date ? formatLocalizedDate(event.date, "HH:mm", lang) : "";
    let introMessage = t.whatsappBookingIntro.replace("{title}", eventTitle || "JNE Nightout") + (dateStr ? ` on ${formatLocalizedDate(event.date, "EEE, MMM d", lang)} at ${timeStr}` : "") + ":";
    let outroMessage = t.whatsappBookingOutro;

    if (event?.whatsapp_message) {
      introMessage = event.whatsapp_message;
      outroMessage = "";
    }

    return [
      introMessage,
      "",
      ...sections,
      "",
      `*${t.whatsappTotal} ${totalPrice.toLocaleString()} ${currency}* (${totalTickets} ${totalTickets !== 1 ? t.tickets : t.ticket})`,
      outroMessage ? "" : null,
      outroMessage || null,
    ].filter(line => line !== null).join("\n");
  };

  const logClick = async () => {
    logAnalyticsEvent('whatsapp_click', event?.id, event?.title);
  };

  const openBookingModal = () => {
    if (eventBlocked) return;
    setIsModalOpen(true);
    setCheckoutStep("select");
  };

  return (
    <>
      {/* TRIGGER UI: Non-bookable state when Sold Out / Cancelled / Completed */}
      {eventBlocked ? (
        <div className="rounded-2xl border border-red-500/25 bg-red-500/[0.07] p-5 text-center space-y-3">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-500/15 border border-red-500/30 text-red-300 text-xs font-extrabold uppercase tracking-wider">
            <Lock className="w-3.5 h-3.5" />
            {effectiveUnavailableLabel}
          </div>
          <p className="text-xs text-white/60 leading-relaxed">
            {unavailableSubtext}
          </p>
          <button
            type="button"
            disabled
            className="w-full py-3.5 rounded-xl bg-white/[0.05] border border-white/10 text-white/35 font-bold text-sm cursor-not-allowed flex items-center justify-center gap-2"
          >
            <Lock className="w-4 h-4" />
            {effectiveUnavailableLabel}
          </button>
        </div>
      ) : !compact ? (
        <div className="rounded-3xl border border-white/[0.06] bg-white/[0.02] backdrop-blur-2xl p-6 sm:p-8 shadow-[0_30px_70px_rgba(0,0,0,0.5)] space-y-6 text-center">
          <p className="text-sm text-white/40">Choose packages and reserve your slots securely</p>
          <button
            onClick={openBookingModal}
            className="w-full flex items-center justify-center gap-2 px-6 py-4 rounded-2xl bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white font-bold text-base transition-all shadow-lg shadow-violet-600/20"
          >
            {t.getTickets || "Get Tickets"}
            <ArrowRight className="w-5 h-5 ml-1" />
          </button>
        </div>
      ) : (
        <button
          onClick={openBookingModal}
          className="hidden md:flex w-full items-center justify-center gap-2 px-6 py-4 rounded-2xl bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white font-bold text-base transition-all shadow-lg shadow-violet-600/20"
        >
          {t.getTickets || "Get Tickets"}
          <ArrowRight className="w-5 h-5 ml-1" />
        </button>
      )}

      {/* MOBILE STICKY VIEWPORT FOOTER BAR */}
      <div className="fixed bottom-0 inset-x-0 z-40 md:hidden bg-[#06060a]/90 backdrop-blur-xl border-t border-white/[0.06] p-4 flex items-center justify-between animate-in slide-in-from-bottom duration-300">
        <div>
          <p className="text-[11px] text-white/40 font-semibold tracking-wide">
            {eventBlocked ? (t.availability || "Availability") : (t.ticketsFrom || "Tickets from")}
          </p>
          {eventBlocked ? (
            <p className="text-base font-extrabold text-red-400">{effectiveUnavailableLabel}</p>
          ) : (
            <p className="text-lg font-bold text-white">
              {(tiers.length ? Math.min(...tiers.map(t => t.price || 0)) : 0).toLocaleString()} {currency}
            </p>
          )}
        </div>
        {eventBlocked ? (
          <button
            type="button"
            disabled
            className="px-5 py-3 rounded-xl bg-red-500/15 border border-red-500/30 text-red-300/80 font-bold text-sm cursor-not-allowed flex items-center gap-1.5"
          >
            <Lock className="w-3.5 h-3.5" />
            {effectiveUnavailableLabel}
          </button>
        ) : (
          <button
            onClick={openBookingModal}
            className="px-6 py-3 rounded-xl bg-violet-600 hover:bg-violet-500 text-white font-bold text-sm transition-all"
          >
            {t.getTickets || "Get Tickets"}
          </button>
        )}
      </div>

      {/* EVENTBRITE-STYLE TWO-COLUMN CHECKOUT MODAL OVERLAY */}
      {isModalOpen && createPortal(
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-0 md:p-6 animate-in fade-in duration-200 text-white">
          
          <div className="relative w-full max-w-5xl h-full md:h-[85vh] bg-[#14141c] border border-transparent md:border-white/10 rounded-none md:rounded-[2.5rem] flex flex-col md:flex-row overflow-hidden shadow-[0_40px_100px_rgba(0,0,0,0.8)]">
            
            {/* Modal Close Icon */}
            <button
              onClick={() => {
                stopPolling();
                setIsModalOpen(false);
                setCheckoutStep("select");
                setPayState("idle");
                setStatusNotice("");
              }}
              className="absolute top-4 right-4 z-50 p-2.5 rounded-full bg-white/5 border border-white/10 text-white/60 hover:text-white hover:bg-white/10 transition-all"
            >
              <X className="w-5 h-5" />
            </button>

            {/* Left Panel: Ticket Selector or Payment Forms */}
            <div className="flex-[3] flex flex-col justify-between h-full bg-[#14141c] border-r border-white/[0.06]">
              
              {/* Header */}
              <div className="p-6 border-b border-white/[0.06] flex items-center gap-3">
                {checkoutStep === "billing" && (
                  <button 
                    onClick={() => setCheckoutStep("select")}
                    className="p-1.5 hover:bg-white/5 rounded-lg text-white/50 hover:text-white transition-all mr-2"
                  >
                    <ArrowLeft className="w-4 h-4" />
                  </button>
                )}
                <div>
                  <h2 className="text-lg font-bold text-white line-clamp-1 pr-12">{eventTitle}</h2>
                  <p className="text-[11px] text-white/40 mt-0.5">{dateStr}</p>
                </div>
              </div>

              {/* Scrollable Body */}
              <div className="flex-1 overflow-y-auto p-6 space-y-6">
                
                {/* STEP 1: Select tickets */}
                {checkoutStep === "select" && (
                  <div className="space-y-4">
                    {remainingCount !== null && remainingCount > 0 && remainingCount <= 10 && (
                      <div className="px-3.5 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-amber-300 text-xs font-semibold flex items-center justify-between">
                        <span>
                          {lang === "fr"
                            ? `Plus que ${remainingCount} place${remainingCount > 1 ? "s" : ""} disponible${remainingCount > 1 ? "s" : ""}`
                            : `Only ${remainingCount} slot${remainingCount > 1 ? "s" : ""} remaining for this event`}
                        </span>
                        {selectedSlots > 0 && (
                          <span className="font-mono text-amber-200/80">
                            {selectedSlots}/{remainingCount}
                          </span>
                        )}
                      </div>
                    )}
                    {tiers.map((tier, i) => {
                      const qty = quantities[i] || 0;
                      const plusDisabled = !canAddTier(i);
                      return (
                        <div
                          key={i}
                          className={`p-5 rounded-2xl border transition-all ${
                            qty > 0 
                              ? "bg-violet-600/10 border-violet-500/50" 
                              : "bg-white/[0.03] border-white/10 hover:bg-white/[0.06]"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-6">
                            <div className="space-y-1 flex-1">
                              <h4 className="font-bold text-white text-base tracking-tight">{translate(tier.label)}</h4>
                              <p className="text-sm font-semibold text-white/70">
                                {Number(tier.price) === 0 ? (
                                  <span className="inline-block px-2.5 py-0.5 rounded text-[11px] font-black uppercase tracking-wider bg-emerald-500/15 border border-emerald-500/30 text-emerald-400">
                                    FREE
                                  </span>
                                ) : (
                                  `${tier.price?.toLocaleString()} ${currency}`
                                )}
                              </p>
                              {tier.description && (
                                <p className="text-xs text-white/40 leading-relaxed pt-1">{translate(tier.description)}</p>
                              )}

                              {/* Included Perks display */}
                              {(tier.headphones_included || tier.seat_included || tier.snack_included || tier.drink_included || (tier.inclusions?.length > 0)) && (
                                <div className="flex flex-wrap gap-1.5 pt-3">
                                  {tier.headphones_included && (
                                    <span className="inline-flex items-center gap-1 text-[10px] text-white/60 bg-white/5 px-2 py-0.5 rounded">
                                      <Headphones className="w-3 h-3 text-violet-400" />
                                      {t.headphones}
                                    </span>
                                  )}
                                  {tier.seat_included && (
                                    <span className="inline-flex items-center gap-1 text-[10px] text-white/60 bg-white/5 px-2 py-0.5 rounded">
                                      <Armchair className="w-3 h-3 text-sky-400" />
                                      {t.seatBlanket}
                                    </span>
                                  )}
                                  {tier.snack_included && (
                                    <span className="inline-flex items-center gap-1 text-[10px] text-white/60 bg-white/5 px-2 py-0.5 rounded">
                                      <Cookie className="w-3 h-3 text-orange-400" />
                                      {t.popcornSnack}
                                    </span>
                                  )}
                                  {tier.drink_included && (
                                    <span className="inline-flex items-center gap-1 text-[10px] text-white/60 bg-white/5 px-2 py-0.5 rounded">
                                      <Coffee className="w-3 h-3 text-emerald-400" />
                                      {t.drink || "Drink"}
                                    </span>
                                  )}
                                  {Array.isArray(tier.inclusions) && tier.inclusions.map((inc, incIdx) => {
                                    if (["Headphones", "Seat / Blanket", "Popcorn / Snack", "Drink"].includes(inc)) return null;
                                    return (
                                      <span key={incIdx} className="inline-flex items-center gap-1 text-[10px] text-white/60 bg-white/5 px-2 py-0.5 rounded border border-white/5">
                                        <Check className="w-3 h-3 text-violet-400" />
                                        {translate(inc)}
                                      </span>
                                    );
                                  })}
                                </div>
                              )}
                            </div>

                            {/* Quantity buttons */}
                            <div className="flex items-center gap-3 shrink-0">
                              <button
                                onClick={() => setQty(i, -1)}
                                disabled={qty === 0}
                                className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 disabled:opacity-20 disabled:cursor-not-allowed flex items-center justify-center border border-white/10 text-white transition-all"
                              >
                                <Minus className="w-3.5 h-3.5" />
                              </button>
                              <span className="text-white font-bold text-base w-6 text-center">{qty}</span>
                              <button
                                onClick={() => setQty(i, 1)}
                                disabled={plusDisabled}
                                className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 disabled:opacity-20 disabled:cursor-not-allowed flex items-center justify-center border border-white/10 text-white transition-all"
                              >
                                <Plus className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>

                           {/* Extras/Add-ons display (only expands if ticket selected) */}
                           {qty > 0 && dynamicAddons.length > 0 && (
                             <div className="mt-5 pt-4 border-t border-white/[0.04] space-y-2 animate-in fade-in slide-in-from-top-1 duration-200">
                               <p className="text-[11px] font-bold text-violet-400 tracking-wide">{t.addPaidExtras || "Add Extras"}</p>
                               {dynamicAddons.map(addon => {
                                 const aqty = addonQty[`${i}_${addon.id}`] || 0;
                                 const Icon = addon.category === "Food" ? Utensils : GlassWater;
 
                                 return (
                                   <div key={addon.id} className="flex items-center justify-between p-2.5 rounded-xl bg-white/[0.02] border border-white/[0.04]">
                                     <div className="flex items-center gap-2">
                                       <div className="w-7 h-7 rounded-lg bg-white/5 flex items-center justify-center text-white/50">
                                         <Icon className="w-3.5 h-3.5" />
                                       </div>
                                       <div>
                                         <p className="text-xs font-semibold text-white/80">{translate(addon.name)}</p>
                                         <p className="text-[10px] text-white/40">{addon.price.toLocaleString()} {currency}</p>
                                       </div>
                                     </div>
                                     <div className="flex items-center gap-2">
                                       <button
                                         onClick={() => setAddon(`${i}_${addon.id}`, -1)}
                                         disabled={aqty === 0}
                                         className="w-6 h-6 rounded bg-white/5 hover:bg-white/10 disabled:opacity-20 flex items-center justify-center text-white text-xs border border-white/10"
                                       >
                                         -
                                       </button>
                                       <span className="text-white text-xs font-bold w-4 text-center">{aqty}</span>
                                       <button
                                         onClick={() => setAddon(`${i}_${addon.id}`, 1)}
                                         className="w-6 h-6 rounded bg-white/5 hover:bg-white/10 flex items-center justify-center text-white text-xs border border-white/10"
                                       >
                                         +
                                       </button>
                                     </div>
                                   </div>
                                 );
                               })}
                             </div>
                           )}
 
                         </div>
                       );
                     })}
                   </div>
                 )}
 
                 {/* STEP 2: Billing & payment detail prompt */}
                 {checkoutStep === "billing" && (
                   <div className="space-y-6 max-w-md mx-auto py-4">
                     <div>
                       <h3 className="text-lg font-bold text-white tracking-tight">
                         {totalPrice === 0 ? "Free Registration" : "Billing & Attendee Info"}
                       </h3>
                       <p className="text-xs text-white/40 mt-1">
                         {totalPrice === 0 
                           ? "Enter attendee name to claim your free ticket"
                           : "Enter details to complete your order"}
                       </p>
                     </div>

                     <div className="space-y-4">
                       {/* Name Input */}
                       <div className="flex flex-col">
                         <label className="text-xs font-semibold text-white/50 mb-2">
                           {t.ticketAttendeeName || "Attendee Name"} <span className="text-red-400">*</span>
                         </label>
                         <input
                           ref={nameInputRef}
                           type="text"
                           required
                           aria-invalid={invalidField === "name"}
                           placeholder={t.ticketNamePlaceholder || "Enter full name"}
                           value={attendeeName}
                           onChange={(e) => {
                             setAttendeeName(e.target.value);
                             if (invalidField === "name") {
                               setInvalidField("");
                               setPayError("");
                             }
                           }}
                           className={`w-full bg-white/5 border rounded-2xl px-4 py-3.5 text-white placeholder:text-white/20 focus:outline-none focus:ring-2 transition-all font-medium text-base ${
                             invalidField === "name"
                               ? "border-red-500/70 ring-2 ring-red-500/20 focus:ring-red-500/40 focus:border-red-500"
                               : "border-white/10 focus:ring-violet-500/40 focus:border-violet-500/40"
                           }`}
                         />
                       </div>

                       {/* Payment Provider Options (Paid Tickets only) */}
                       {totalPrice > 0 && (
                         <>
                           {/* Order Fee Summary */}
                           <div className="rounded-2xl bg-white/[0.02] border border-white/[0.06] p-4 space-y-2">
                             <div className="flex justify-between items-center text-xs text-white/50">
                               <span>{t.subtotal || "Subtotal"}</span>
                               <span className="font-mono text-white/80">{subtotal.toLocaleString()} {currency}</span>
                             </div>
                             {serviceFee > 0 && (
                               <div className="flex justify-between items-center text-xs text-white/50">
                                 <span>{t.serviceFee || "Processing Fee"}</span>
                                 <span className="font-mono text-white/80">{serviceFee.toLocaleString()} {currency}</span>
                               </div>
                             )}
                             <div className="flex justify-between items-center pt-2 border-t border-white/[0.04] text-sm font-bold text-white">
                               <span>Total</span>
                               <span className="text-amber-400 font-extrabold">{totalPrice.toLocaleString()} {currency}</span>
                             </div>
                           </div>

                           <div ref={gatewaySectionRef} className="flex flex-col">
                             <label className="text-xs font-semibold text-white/50 mb-2">
                               Payment Method <span className="text-red-400">*</span>
                             </label>
                             <div className={`grid grid-cols-3 gap-2 rounded-2xl transition-all ${invalidField === "gateway" ? "p-1 ring-2 ring-red-500/50 bg-red-500/5" : ""}`}>
                               <button
                                 type="button"
                                 onClick={() => {
                                   setSelectedGateway("CM_MTNMOMO");
                                   if (invalidField === "gateway") { setInvalidField(""); setPayError(""); }
                                 }}
                                 className={`flex items-center justify-center py-3 rounded-2xl border font-bold text-xs transition-all ${
                                   selectedGateway === "CM_MTNMOMO"
                                     ? "bg-[#ffcc00] border-[#ffcc00] text-black shadow-lg"
                                     : "bg-white/5 border-white/10 text-white/60 hover:bg-white/10"
                                 }`}
                               >
                                 MTN MoMo
                               </button>
                               <button
                                 type="button"
                                 onClick={() => {
                                   setSelectedGateway("CM_ORANGE");
                                   if (invalidField === "gateway") { setInvalidField(""); setPayError(""); }
                                 }}
                                 className={`flex items-center justify-center py-3 rounded-2xl border font-bold text-xs transition-all ${
                                   selectedGateway === "CM_ORANGE"
                                     ? "bg-[#ff6600] border-[#ff6600] text-white shadow-lg"
                                     : "bg-white/5 border-white/10 text-white/60 hover:bg-white/10"
                                 }`}
                               >
                                 Orange
                               </button>
                               <button
                                 type="button"
                                 onClick={() => {
                                   setSelectedGateway("CARD");
                                   if (invalidField === "gateway" || invalidField === "phone") { setInvalidField(""); setPayError(""); }
                                 }}
                                 className={`flex items-center justify-center py-3 rounded-2xl border font-bold text-xs transition-all ${
                                   selectedGateway === "CARD"
                                     ? "bg-violet-600 border-violet-600 text-white shadow-lg"
                                     : "bg-white/5 border-white/10 text-white/60 hover:bg-white/10"
                                 }`}
                               >
                                 Credit Card
                               </button>
                             </div>
                           </div>

                           {selectedGateway !== "CARD" && (
                             <div className="flex flex-col animate-in fade-in slide-in-from-top-1 duration-200">
                               <label className="text-xs font-semibold text-white/50 mb-2">
                                 Phone Number <span className="text-red-400">*</span>
                               </label>
                               <div className="flex gap-2">
                                 <div className="flex items-center gap-1.5 px-3 py-3.5 bg-white/5 border border-white/10 rounded-2xl text-white/60 font-bold text-sm shrink-0">
                                   🇨🇲 +237
                                 </div>
                                 <div className="relative flex-1">
                                   <input
                                     ref={phoneInputRef}
                                     type="tel"
                                     required
                                     aria-invalid={invalidField === "phone"}
                                     placeholder="6XX XXX XXX"
                                     value={phoneNumber}
                                     onChange={(e) => {
                                       const nextVal = e.target.value;
                                       setPhoneNumber(nextVal);
                                       if (invalidField === "phone") {
                                         setInvalidField("");
                                         setPayError("");
                                       }
                                       const detected = detectCameroonGateway(nextVal);
                                       if (detected && !selectedGateway) {
                                         setSelectedGateway(detected);
                                         if (invalidField === "gateway") {
                                           setInvalidField("");
                                           setPayError("");
                                         }
                                       }
                                     }}
                                     className={`w-full bg-white/5 border rounded-2xl px-4 py-3.5 text-white placeholder:text-white/20 focus:outline-none focus:ring-2 transition-all font-medium text-base ${
                                       invalidField === "phone"
                                         ? "border-red-500/70 ring-2 ring-red-500/20 focus:ring-red-500/40 focus:border-red-500"
                                         : "border-white/10 focus:ring-violet-500/40 focus:border-violet-500/40"
                                     }`}
                                   />
                                 </div>
                               </div>
                               {(() => {
                                 const detected = detectCameroonGateway(phoneNumber);
                                 if (detected && selectedGateway && selectedGateway !== "CARD" && detected !== selectedGateway) {
                                   const detectedLabel = detected === "CM_MTNMOMO" ? "MTN MoMo" : "Orange Money";
                                   return (
                                     <button
                                       type="button"
                                       onClick={() => setSelectedGateway(detected)}
                                       className="mt-2 text-left text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-xl px-3 py-2 hover:bg-amber-500/15 transition-colors"
                                     >
                                       {lang === "fr"
                                         ? `Ce numéro semble être un numéro ${detectedLabel}. Touchez ici pour passer à ${detectedLabel}.`
                                         : `This looks like an ${detectedLabel} number. Tap here to switch to ${detectedLabel}.`}
                                     </button>
                                   );
                                 }
                                 return null;
                               })()}
                             </div>
                           )}
                         </>
                       )}
                     </div>

                     {payError && (() => {
                       const checklist = payState === "error"
                         ? getPayunitErrorChecklist(payErrorRaw, { phone: phoneNumber, amount: totalPrice, currency, lang })
                         : null;
                       return (
                         <div className="space-y-2.5">
                           {checklist ? (
                             <div className="p-3.5 rounded-xl bg-red-500/8 border border-red-500/20 space-y-2.5">
                               <p className="text-red-300 text-xs font-bold">{checklist.title}</p>
                               <ol className="space-y-1.5 text-[11.5px] text-white/80 leading-relaxed">
                                 {checklist.items.map((item, idx) => (
                                   <li key={idx} className="flex items-start gap-2">
                                     <span className="w-4 h-4 rounded-full bg-red-500/20 border border-red-500/30 text-red-300 text-[10px] font-bold flex items-center justify-center shrink-0 mt-0.5">
                                       {idx + 1}
                                     </span>
                                     <span>{item}</span>
                                   </li>
                                 ))}
                               </ol>
                             </div>
                           ) : (
                             <p className="text-red-400 text-xs font-semibold leading-relaxed p-3 rounded-lg bg-red-500/5 border border-red-500/10">
                               {payError}
                             </p>
                           )}
                           {totalPrice > 0 && payState === "error" && (
                             <button
                               type="button"
                               onClick={() => handlePayment({ forceHostedRedirect: true })}
                               disabled={payState === "processing"}
                               className="w-full py-2.5 px-4 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-white/80 hover:text-white text-xs font-semibold transition-all"
                             >
                               {lang === "fr"
                                 ? "Toujours bloqué ? Payer sur la page sécurisée PayUnit →"
                                 : "Having trouble with the popup? Pay on PayUnit Secure Page →"}
                             </button>
                           )}
                         </div>
                       );
                     })()}
                   </div>
                 )}

                {/* STEP 3: Polling for USSD Pin Confirm */}
                {checkoutStep === "polling" && (
                  <div className="flex flex-col items-center justify-center py-10 text-center max-w-sm mx-auto space-y-5">
                    <div className="relative">
                      <div className={`w-16 h-16 rounded-full border-4 border-amber-500/20 border-t-amber-500 flex items-center justify-center ${payState === "awaiting_confirmation" && !isCheckingStatus ? "" : "animate-spin"}`} />
                      <Loader2 className={`w-6 h-6 text-amber-400 absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 ${payState === "awaiting_confirmation" && !isCheckingStatus ? "" : "animate-pulse"}`} />
                    </div>
                    
                    <div>
                      <h4 className="text-white font-bold text-lg tracking-tight mb-2">
                        {payState === "awaiting_confirmation"
                          ? "Awaiting Mobile Money Confirmation"
                          : (t.checkYourPhone || "Check your phone")}
                      </h4>
                      <p className="text-white/60 text-sm">
                        {payState === "awaiting_confirmation"
                          ? "Your payment may still be confirming with your mobile network."
                          : (t.enterPin || "A USSD payment prompt has been sent. Please enter your mobile money PIN to confirm.")}
                      </p>
                    </div>

                    {statusNotice && (
                      <p className="text-amber-300 text-xs leading-relaxed bg-amber-500/10 border border-amber-500/25 py-3 px-4 rounded-xl">
                        {statusNotice}
                      </p>
                    )}

                    {(() => {
                      const cleanPhone = phoneNumber.replace(/\D/g, '');
                      const isMTN = /^(67|650|651|652|653|654|68)/.test(cleanPhone);
                      const isOrange = /^(69|655|656|657|658|659)/.test(cleanPhone);
                      
                      if (isMTN) return <p className="text-amber-400/90 text-xs bg-amber-500/5 border border-amber-500/10 py-2.5 px-4 rounded-xl">{t.noPopupMtn || "Dial *126# if you didn't receive a popup."}</p>;
                      if (isOrange) return <p className="text-amber-400/90 text-xs bg-amber-500/5 border border-amber-500/10 py-2.5 px-4 rounded-xl">{t.noPopupOrange || "Dial #150*50# to authorize the prompt."}</p>;
                      return null;
                    })()}

                    <div className="flex flex-col w-full gap-2.5 pt-1">
                      <button
                        type="button"
                        onClick={handleManualVerify}
                        disabled={isCheckingStatus}
                        className={`w-full px-6 py-3 rounded-full text-xs font-bold transition-all flex items-center justify-center gap-2 ${
                          payState === "awaiting_confirmation"
                            ? "bg-amber-400 hover:bg-amber-300 text-black shadow-lg shadow-amber-500/15"
                            : "bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-emerald-300"
                        }`}
                      >
                        {isCheckingStatus && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        {isCheckingStatus ? "Checking PayUnit..." : "I've Paid — Check Payment Status"}
                      </button>

                      <button 
                        type="button"
                        onClick={handleCancelPayment}
                        disabled={isCheckingStatus}
                        className="w-full px-6 py-2.5 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 text-white/70 hover:text-white text-xs font-semibold transition-all flex items-center justify-center gap-2"
                      >
                        <X className="w-3.5 h-3.5" />
                        {t.cancelPayment || "Cancel Payment"}
                      </button>
                    </div>
                  </div>
                )}

                {/* STEP 4: Success Ticket Render */}
                {checkoutStep === "success" && (
                  <div className="max-w-md mx-auto py-2 animate-in zoom-in-95 duration-200">
                    {/* On mobile devices: Show the ticket right here inside the main scroll view */}
                    <div className="md:hidden">
                      <GuestTicket 
                        booking={finalBooking} 
                        event={event} 
                        onDone={() => {
                          setIsModalOpen(false);
                          setCheckoutStep("select");
                          setPayState("idle");
                          setAttendeeName("");
                          setPhoneNumber("");
                        }} 
                      />
                    </div>

                    {/* On desktop viewports: Show a congratulations panel since the ticket is forming in the right sidebar */}
                    <div className="hidden md:flex flex-col items-center justify-center text-center p-8 space-y-6">
                      <div className="w-16 h-16 bg-emerald-500/10 border border-emerald-500/20 rounded-full flex items-center justify-center text-emerald-400">
                        <Check className="w-8 h-8" />
                      </div>
                      <div className="space-y-2">
                        <h3 className="text-2xl font-extrabold text-white tracking-tight">{t.ticketConfirmed || "Booking Confirmed!"}</h3>
                        <p className="text-white/60 text-sm max-w-sm">
                          {t.ticketConfirmedDesc || "Your payment was processed successfully. You can download your ticket from the preview panel on the right."}
                        </p>
                      </div>
                      
                      <button
                        onClick={() => {
                          setIsModalOpen(false);
                          setCheckoutStep("select");
                          setPayState("idle");
                          setAttendeeName("");
                          setPhoneNumber("");
                          setSelectedGateway("");
                        }}
                        className="px-8 py-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-white font-semibold transition-all"
                      >
                        {t.ticketDone || "Done"}
                      </button>
                    </div>
                  </div>
                )}

              </div>

              {/* Sticky Left footer */}
              <div className="p-6 border-t border-white/[0.06] bg-[#14141c] flex items-center justify-between z-10 shrink-0">
                {checkoutStep === "select" && (
                  <>
                    <span className="hidden md:inline text-[11px] text-white/40 font-semibold tracking-wide">Powered by JNE Events</span>
                    
                    {/* Mobile Viewports: Show total + fee transparency above Check out button */}
                    <div className="flex flex-col w-full gap-3 md:hidden">
                      {totalTickets > 0 && (
                        <div className="flex items-center justify-between text-xs px-1">
                          <span className="text-white/50">
                            Total{serviceFee > 0 ? ` (incl. ${serviceFee.toLocaleString()} ${currency} ${t.serviceFee || "fee"})` : ""}
                          </span>
                          <span className="font-mono font-extrabold text-sm text-amber-400">
                            {totalPrice.toLocaleString()} {currency}
                          </span>
                        </div>
                      )}
                      <button
                        onClick={() => setCheckoutStep("billing")}
                        disabled={totalTickets === 0}
                        className="w-full py-3.5 rounded-xl bg-violet-600 hover:bg-violet-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-bold text-sm transition-all shadow-lg shadow-violet-600/10"
                      >
                        Check out
                      </button>
                      {totalTickets > 0 && (
                        <a
                          href={`https://wa.me/${whatsappBase}?text=${encodeURIComponent(buildWhatsAppMessage())}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={logClick}
                          className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-white/85 text-xs font-bold text-center transition-all"
                        >
                          {t.bookViaWhatsApp || "Book via WhatsApp"}
                        </a>
                      )}
                    </div>
                  </>
                )}

                {checkoutStep === "billing" && (
                  <>
                    <span className="text-[11px] text-white/40 font-semibold tracking-wide">Powered by JNE Events</span>
                    <button
                      type="button"
                      onClick={() => handlePayment()}
                      disabled={payState === "processing"}
                      className="flex items-center justify-center gap-2 px-8 py-3.5 rounded-2xl bg-gradient-to-r from-amber-400 to-amber-500 hover:from-amber-300 hover:to-amber-400 disabled:opacity-40 text-black font-extrabold text-sm tracking-wide transition-all shadow-lg shadow-amber-500/10"
                    >
                      {payState === "processing" ? <Loader2 className="w-4 h-4 animate-spin" /> : (totalPrice === 0 ? "Claim Free Ticket" : (t.payNow || "Pay Now"))}
                    </button>
                  </>
                )}
              </div>

            </div>

            {/* Right Panel: Cart Summary or Ticket Preview (Dynamic Sidebar) */}
            <div className="hidden md:flex flex-[2] flex-col h-full bg-[#14141c] p-6 justify-between overflow-y-auto z-10 select-none">
              
              {checkoutStep === "select" ? (
                <div className="space-y-6 h-full flex flex-col justify-between">
                  <div className="space-y-6">
                    {/* Event Image */}
                    {event.image_url && (
                      <img
                        src={event.image_url}
                        alt="Event poster"
                        className="w-full aspect-[16/10] object-cover rounded-2xl border border-white/[0.06]"
                      />
                    )}

                    <div className="space-y-4">
                      <h3 className="text-xs font-bold text-white/40 tracking-wide">Order Summary</h3>

                      {totalTickets === 0 ? (
                        <div className="flex flex-col items-center justify-center py-10 text-center text-white/20 space-y-3">
                          <div className="w-12 h-12 rounded-full bg-white/5 flex items-center justify-center">
                            <ShoppingCart className="w-5 h-5 text-white/30" />
                          </div>
                          <p className="text-xs font-medium">Select tickets to continue</p>
                        </div>
                      ) : (
                        <div className="space-y-4">
                          {/* Ticket rows in cart */}
                          <div className="divide-y divide-white/[0.04] space-y-3">
                            {tiers.map((tier, i) => {
                              const qty = quantities[i] || 0;
                              if (qty === 0) return null;
                              return (
                                <div key={i} className="flex justify-between items-start text-sm pt-3 first:pt-0">
                                  <div className="text-white/80">
                                    <span className="font-bold text-white mr-2">{qty}x</span>
                                    {tier.label}
                                  </div>
                                  <span className="text-white font-semibold">{(qty * tier.price).toLocaleString()} {currency}</span>
                                </div>
                              );
                            })}

                            {/* Addon rows in cart */}
                            {tiers.map((tier, i) => {
                              if (!quantities[i]) return null;
                              return dynamicAddons
                                .filter(a => addonQty[`${i}_${a.id}`] > 0)
                                .map(a => {
                                  const aqty = addonQty[`${i}_${a.id}`];
                                  return (
                                    <div key={a.id} className="flex justify-between items-center text-xs text-white/50 pt-2">
                                      <span>{aqty}x {a.name} ({tier.label})</span>
                                      <span>{(aqty * a.price).toLocaleString()} {currency}</span>
                                    </div>
                                  );
                                });
                            })}
                          </div>

                          {/* Total row with Fee Breakdown */}
                          <div className="border-t border-white/[0.06] pt-4 space-y-2">
                            {serviceFee > 0 && (
                              <>
                                <div className="flex justify-between items-center text-xs text-white/50">
                                  <span>{t.subtotal || "Subtotal"}</span>
                                  <span className="font-mono">{subtotal.toLocaleString()} {currency}</span>
                                </div>
                                <div className="flex justify-between items-center text-xs text-white/50">
                                  <span>{t.serviceFee || "Processing Fee"}</span>
                                  <span className="font-mono">{serviceFee.toLocaleString()} {currency}</span>
                                </div>
                              </>
                            )}
                            <div className="flex justify-between items-center pt-2 border-t border-white/[0.04]">
                              <span className="text-sm font-bold text-white/70">Total</span>
                              <span className="text-xl font-extrabold text-white">{totalPrice.toLocaleString()} {currency}</span>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {totalTickets > 0 && (
                    <div className="border-t border-white/[0.04] pt-4 mt-6">
                      <button
                        onClick={() => setCheckoutStep("billing")}
                        className="w-full py-3.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-white font-bold text-sm transition-all mb-3 shadow-lg shadow-violet-600/10"
                      >
                        Check out
                      </button>
                      <a
                        href={`https://wa.me/${whatsappBase}?text=${encodeURIComponent(buildWhatsAppMessage())}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={logClick}
                        className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-white/85 text-xs font-bold transition-all text-center"
                      >
                        {t.bookViaWhatsApp || "Book via WhatsApp"}
                      </a>
                    </div>
                  )}
                </div>
              ) : (
                // Live preview forming/completed ticket view
                <div className="space-y-3 flex flex-col justify-start h-full pt-3 pb-6 overflow-y-auto animate-in fade-in duration-300">
                  <div className="text-center">
                    <h3 className="text-[11px] font-bold uppercase tracking-wider text-white/40">
                      {checkoutStep === "success" ? "Your Ticket" : "Ticket Preview"}
                    </h3>
                  </div>
                  
                  <VerticalTicket
                    booking={checkoutStep === "success" ? finalBooking : null}
                    event={event}
                    attendeeName={attendeeName}
                    tierLabel={
                      tiers
                        .map((tier, i) => quantities[i] > 0 ? `${quantities[i]}x ${tier.label}` : null)
                        .filter(Boolean)
                        .join(", ") || tiers.find((_, i) => quantities[i] > 0)?.label
                    }
                    price={totalPrice}
                    isPreview={checkoutStep !== "success"}
                    ticketId={checkoutStep === "success" ? finalBooking?.ticket_id : undefined}
                    showActions={checkoutStep === "success"}
                    showDone={false}
                    onDone={() => {
                      setIsModalOpen(false);
                      setCheckoutStep("select");
                      setPayState("idle");
                      setAttendeeName("");
                      setPhoneNumber("");
                    }}
                  />
                </div>
              )}

            </div>

          </div>
        </div>,
        document.body
      )}
    </>
  );
}