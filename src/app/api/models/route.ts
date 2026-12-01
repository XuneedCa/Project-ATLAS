import { NextResponse } from "next/server";
import { getProviderStatusesAsync, getPublishedModelCatalog } from "@/lib/providers";

export const dynamic = "force-dynamic";

export async function GET() {
  const [catalog, providers] = await Promise.all([
    getPublishedModelCatalog(),
    getProviderStatusesAsync(),
  ]);
  return NextResponse.json({
    models: catalog.models,
    modelErrors: catalog.errors,
    syncedAt: catalog.syncedAt,
    providers,
  });
}
