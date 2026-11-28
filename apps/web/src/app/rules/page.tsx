import Link from "next/link";
import { DEFAULT_OVERRIDE_APPROVAL_USDC, SYNC_GRACE_HOURS } from "@goalfi/services";
import { LegalPage, contactLine } from "@/components/legal/legal-page";
import { services } from "@/lib/server/services";

export const metadata = { title: "How results are decided" };
export const dynamic = "force-dynamic";

/** The resolution policy: how outcomes are decided, including the unusual cases. Mirrors what the code does. */
export default function Rules() {
  const t = services().overrideApprovalUsdc;
  const threshold = t === undefined ? DEFAULT_OVERRIDE_APPROVAL_USDC : t;
  return (
    <LegalPage title="How results are decided" updated="28 November 2026">
      <p>
        Every challenge publishes its rules and success criteria before anyone joins or trades. GoalFi settles the challenge, and its market if it has one,
        from those rules and the evidence, never from what anyone would prefer. This page covers the normal case and the unusual ones. Questions: {contactLine()}.
      </p>

      <h2>The normal case</h2>
      <ul>
        <li><b>Trading closes at the challenge’s end time.</b> The market on Solana stops accepting trades then, whatever happens on GoalFi.</li>
        <li><b>The result is computed, not chosen.</b> GoalFi applies the challenge’s success rule to approved evidence and, for connected apps, the synced data. The challenge page shows the computed result and why.</li>
        <li>
          <b>Settling waits until everything is final:</b> the challenge has ended; every submission has been reviewed; no dispute is open; and the dispute window
          (set per challenge, shown on its page) has passed since the last decision. Challenges verified by a connected app also wait {SYNC_GRACE_HOURS} hours after the end, so late syncs from watches still count.
        </li>
        <li><b>Who presses the button:</b> challenges set to “settle automatically” settle by themselves as soon as nothing blocks them. Otherwise a challenge admin confirms, and can only confirm the computed result.</li>
        <li><b>Winnings:</b> once a market settles, each winning share can be claimed for 1 unit of the market’s currency, straight from the market to your wallet, at any time.</li>
      </ul>

      <h2>Reviews and disputes</h2>
      <ul>
        <li>Verifiers approve or reject each submission. They can’t review their own.</li>
        <li>If a challenge has a review deadline, anything not approved by then counts as rejected. The person who submitted it can still dispute that.</li>
        <li>The submitter can dispute a rejection. Any other participant can dispute an approval. Disputes must be opened within the dispute window, once per submission.</li>
        <li>A challenge admin who isn’t part of the dispute rules on it, and that ruling is final. The challenge can’t settle while a dispute is open.</li>
      </ul>

      <h2>Unusual cases</h2>
      <ul>
        <li>
          <b>The market is never funded.</b> A challenge with a market only starts once its opening liquidity is in. If that doesn’t happen before the end date, the challenge is
          cancelled and nothing is settled. Anything partly deposited stays with the person who deposited it, as their share of the pool.
        </li>
        <li><b>The market couldn’t be created on Solana.</b> The challenge still settles from its evidence, just without a market.</li>
        <li><b>Someone leaves or deletes their account.</b> They’re withdrawn from challenges that haven’t settled, and withdrawn participants don’t count toward the result.</li>
        <li><b>Too few people take part.</b> The success rule decides. When it asks for a minimum number of participants or completers and that isn’t met, the result is NO.</li>
        <li>
          <b>A fitness or app service is down.</b> Data that syncs within {SYNC_GRACE_HOURS} hours after the end counts. After that, the result is computed from what synced.
          On “watch or proof” challenges, participants can upload proof instead. Only data recorded by a device counts; hand-entered data never does.
        </li>
        <li>
          <b>Solana or GoalFi has a problem while settling.</b> Nothing is marked settled until Solana confirms it. If the settlement wasn’t sent, it is undone and tried again.
          If it was sent but not confirmed, GoalFi keeps checking the chain and finishes it. Admins are alerted when this takes too long.
        </li>
        <li>
          <b>Emergency stop.</b> If something looks wrong (a bug, an attack, a pricing problem), a platform admin can pause GoalFi. A banner on every page then says why.
          While paused, GoalFi doesn’t allow trading or funding on its screens, create markets or settle anything. Claiming winnings from markets that already settled keeps working.
          The market contract itself is public, so trades sent to it directly can’t be stopped.
        </li>
      </ul>

      <h2>Overriding a result</h2>
      <ul>
        <li>Only a platform admin can settle a challenge differently from the computed result, and only with a written reason. Every override is kept in the audit log.</li>
        <li>
          {threshold === null
            ? <>On this site, one platform admin can approve an override alone.</>
            : <>If the market holds {threshold} or more in its currency, a <b>second platform admin must approve</b> the override first. The challenge can’t settle while an override is waiting.</>}
        </li>
        <li>Overrides are for clear mistakes, for example evidence lost in an outage or a rule applied to the wrong data. They are not for changing a result someone dislikes.</li>
      </ul>

      <h2>Fair play</h2>
      <ul>
        <li>Participants can only bet that their own challenge succeeds (YES). Anyone found holding NO is flagged publicly and loses reputation if they then fail.</li>
        <li>The creator, co-admins and verifiers can’t trade on the challenge’s market. A trade by any of them is flagged publicly and costs reputation.</li>
        <li>Market sizes are capped by the creator’s reputation, and are smaller for goals that are easier to fake. See the <Link href="/terms">terms</Link> for the full rules.</li>
      </ul>
    </LegalPage>
  );
}
