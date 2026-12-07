---
description: Connect Kalshi and Polymarket, see your balance and positions, let VOOL place Kalshi bets under your limits, and fix a connection that fails.
---

# Prediction markets

> **Not in the 0.8.0-beta downloads.** Prediction markets were added on `main` after 0.8.0 and
> ship in the next release. The 0.8.0-beta app has no Prediction markets section.

VOOL can connect to your **Kalshi** and **Polymarket** accounts to read your balance and the value
of your positions. Polymarket is read-only. On Kalshi, VOOL can also place bets for you, but only
after you turn betting on with your own limits, and only bets you approve or that a permission you
gave covers. See [Kalshi bets](#kalshi-bets). VOOL never sells, changes or cancels an order, and
never moves money in or out of your account.

Both live in **Settings → Connections → Prediction markets**. Each has **Connect** and **Help to
connect**. Nothing contacts Kalshi or Polymarket until you press **Check and save**.

## Kalshi

Kalshi gives each API key two parts: a **Key ID** and a **private key file**.

1. Sign in at kalshi.com. Kalshi accounts are for US residents.
2. Open your account settings (**Account & security**), find **API Keys** and press **Create New
   API Key**.
3. Kalshi shows the Key ID and downloads the private key file. Keep the file: Kalshi cannot show it
   again.
4. In VOOL, press **Connect Kalshi**. Paste the Key ID, then press **Choose key file** (or paste
   everything in the file, including the BEGIN and END lines).
5. Press **Check and save**. VOOL signs one request for your balance with the key file and sends
   it to Kalshi. Only a key Kalshi accepts is saved, and VOOL shows your cash and the value of
   your positions.

The key file never leaves this computer: only the signature of that one request does. VOOL reads
the file in the app and keeps it with your other keys. Kalshi keys can also trade, so keep the
file private, and delete the key on Kalshi if you stop using it.

## Polymarket

Polymarket needs no key. VOOL reads the value of your positions from Polymarket's public data,
using your wallet address.

1. Open polymarket.com and sign in.
2. Open your profile and copy your wallet address. It starts with **0x**.
3. In VOOL, press **Connect Polymarket**, paste the address and press **Check and save**.

VOOL reads the value of your open positions once and saves the address. The address is public.
VOOL never asks for your password, private key or recovery phrase.

## Your connections

A saved connection is listed on the **Connected** card at the top of **Settings → Connections**:

* **Test** reads the balance (Kalshi) or the position value (Polymarket) again and shows it.
* **Change key** (Kalshi) or **Change address** (Polymarket) replaces what you saved.
* **Disconnect** asks first, then deletes the connection from this computer. Nothing is sent
  anywhere. To stop a Kalshi key working everywhere, also delete it on Kalshi.

## Kalshi bets

Betting is off until you turn it on. It lives under **Kalshi bets** in **Settings → Connections →
Prediction markets**, and needs a connected Kalshi key.

### Limits

Turn on **Allow real-money bets on Kalshi**, set **Most per bet** and **Most per day** in dollars
(both above 0) and press **Turn on with these limits**. No bet goes past either limit, fees
included, whoever asked for it. The day is the last 24 hours. Change the limits later with **Save
limits**. Turning the switch off stops betting at once, so no bet and no permission can place one.

### How a bet is asked for

In chat, you can ask VOOL about Kalshi markets, your positions, or for a bet, such as "put $5 on
Yes in this market". VOOL works out the bet and hands it to Settings. It never sends a bet on its
own say-so:

* With no permission, the bet waits under **Bets waiting for you**, with the market, the side, the
  number of contracts, the price and the most it can cost. **Approve bet** sends that exact bet
  once. **Decline** drops it. A bet nobody decides on expires after an hour.
* Every bet is all or nothing: Kalshi fills it completely at that price or better right away, or
  not at all, and it never costs more than the most shown.

### Auto-bet permissions

A permission lets VOOL in chat, or one skill you name, place bets without asking each time. You
give it a limit per bet, a limit per day and a number of days (1 to 90). It can never go above
your betting limits. Your limits still apply on top of it. **Revoke** ends it at once.

A skill counts only when you picked it yourself in that message and the skill lists Kalshi bets
among its tools. A bet asked from outside this computer, such as from a chat app, or by an agent,
is never covered by a permission: it always waits for your approval. A skill can never give itself a permission, and anything a skill asks without one
waits for your approval like any other bet.

### Receipts

**Recent bets** keeps every bet: who asked, whether you approved it or a permission covered it,
what was filled and what it cost with fees. When Kalshi refuses a bet, it says why and nothing is
spent.

If Kalshi's answer is lost on the way, VOOL does not know whether the bet was placed and never
sends it again. The bet shows as **Unclear if it was placed** and counts against your limits.
Check your orders on Kalshi, then press **It was placed** or **It was not placed**.

## What can go wrong

When a check fails, the message says why and that nothing was saved:

| Message says | What to do |
| --- | --- |
| Kalshi rejected the key | Check the Key ID and that the file belongs to the same key. Kalshi also checks the time of each request, so turn on automatic time on your computer |
| That is not a key file VOOL can use | Choose the file Kalshi downloaded when you made the key. A file with a password on it cannot be used: make a new key |
| That is not a wallet address | Copy the whole address: 0x followed by 40 letters and numbers |
| Polymarket shows positions worth $0 | Polymarket has no open positions for that address. Check you copied the address from your own profile |
| Could not reach the service, or it did not answer in time | Check your internet connection. A chat set to Local Only does not go online. Try again later |
| The service is limiting requests | Wait a few minutes and press **Test** again |
| A bet says "Not placed" | Kalshi refused it, and nothing was spent. The line under it says why: not enough money in the account, a key Kalshi no longer accepts, or another refusal |
| VOOL says a bet is above your limit | Raise **Most per bet** or **Most per day**, or ask for a smaller bet |

## What to do next

* See all keys and connections — see [Provider keys](provider-keys.md).
* Set what VOOL may spend — see [Spending limits and price guards](spending-limits.md).
