import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import HeroSection from "../components/home/HeroSection";
import ThisWeekendSection from "../components/home/ThisWeekendSection";
import FeaturedEvents from "../components/home/FeaturedEvents";
import GallerySection from "../components/home/GallerySection";
import RentalsPromoSection from "../components/home/RentalsPromoSection";
import NewsletterSection from "../components/home/NewsletterSection";
import SEO from "../components/common/SEO";

import { isEventThisWeekend } from "@/utils/dateUtils";
import { getCachedEvents, saveCachedEvents } from "@/utils/eventsCache";

export default function Home() {
  const { data: events = [], isLoading } = useQuery({
    queryKey: ["events"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('jne_events')
        .select('*')
        .order('date', { ascending: true });
      if (error) throw error;
      saveCachedEvents(data);
      return data || [];
    },
    placeholderData: getCachedEvents,
  });

  const now = new Date();
  const upcomingEvents = events
    .filter(
      (e) =>
        (e.status === "upcoming" || e.status === "ongoing" || e.status === "sold_out" || !e.status) &&
        new Date(e.date) >= now
    )
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  // 1. Events happening this weekend (Friday - Sunday)
  const weekendEvents = upcomingEvents.filter((e) => isEventThisWeekend(e.date));

  // 2. Events explicitly marked as featured by admin
  const featuredEvents = upcomingEvents.filter((e) => e.featured);

  return (
    <div>
      <SEO
        description="Experience the best night outs with JNE Events. From premium movie nights to live music, exclusive gatherings, and equipment rentals, find your next experience here."
        keywords={["social events", "nightlife", "movie tickets", "equipment rental", "sound system rental", "projector rental", "event staff"]}
      />
      <HeroSection />
      <ThisWeekendSection events={weekendEvents} />
      <FeaturedEvents events={featuredEvents} isLoading={isLoading} />
      <RentalsPromoSection />
      <GallerySection />
      <NewsletterSection />
    </div>
  );
}