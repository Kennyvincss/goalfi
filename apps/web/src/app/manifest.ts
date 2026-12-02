import type { MetadataRoute } from "next";

/** Lets phones "Add to Home Screen". On iPhone, push notifications only work from the home-screen app. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "GoalFi",
    short_name: "GoalFi",
    description: "Turn your goals into markets.",
    start_url: "/dashboard",
    display: "standalone",
    background_color: "#000000",
    theme_color: "#4f46e5",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
