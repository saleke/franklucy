import Link from "next/link";
import { BrandLogo } from "@/components/ui/brand-logo";

export const metadata = { title: "Account setup | FrankLucy" };

export default function AccountSetupPage() {
  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-12">
      <section className="w-full max-w-md space-y-5 rounded-2xl border border-border bg-surface p-6 shadow-xl">
        <BrandLogo size="lg" />
        <h1 className="text-xl font-bold text-text-primary">Account setup</h1>
        <p className="text-sm text-text-secondary">
          Staff accounts are created by a FrankLucy administrator. Contact your administrator for access.
        </p>
        <p className="text-sm text-text-secondary">
          Setting up a new installation? Apply the database migrations, then run <code>npm run db:bootstrap</code> to create the first owner.
        </p>
        <Link href="/login" className="inline-block text-sm font-semibold text-brand underline">
          Back to sign in
        </Link>
      </section>
    </main>
  );
}
