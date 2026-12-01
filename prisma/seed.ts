import { ensureDatabaseSeeded } from "../src/lib/bootstrap";
import { prisma } from "../src/lib/prisma";

async function main() {
  await ensureDatabaseSeeded();
  const [domains, invites, circuit] = await Promise.all([
    prisma.allowedDomain.count(),
    prisma.inviteCode.count(),
    prisma.dailyCircuit.count(),
  ]);
  console.log(
    `[ATLAS Seed] Ready: ${domains} allowed domains, ${invites} invite codes, ${circuit} circuit record(s).`
  );
}

main()
  .catch((err) => {
    console.error("[ATLAS Seed] Failed:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
