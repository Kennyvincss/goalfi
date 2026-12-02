import Image from "next/image";
import Link from "next/link";

export function Logo() {
  return (
    <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight" aria-label="GoalFi home">
      <Image src="/brand/logo-tile.png" alt="" width={32} height={32} className="size-8 rounded-lg" priority />
      <span className="text-lg">GoalFi</span>
    </Link>
  );
}
