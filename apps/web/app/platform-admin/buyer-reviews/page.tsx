import { getBuyerReviews } from "./actions";
import { BuyerReviewsClient } from "./buyer-reviews-client";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function BuyerReviewsPage() {
  const reviews = await getBuyerReviews();
  return <BuyerReviewsClient reviews={reviews} />;
}
