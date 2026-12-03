import Link from "next/link";

export default function NotFound() {
  return (
    <div className="space-y-4 py-16 text-center">
      <h1 className="text-xl font-semibold">Not found</h1>
      <Link href="/" className="text-sm underline">
        Back to leaderboards
      </Link>
    </div>
  );
}
