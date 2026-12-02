---
description: Connect Kalshi and Polymarket read-only, see your balance and positions, and fix a connection that fails.
---

# Prediction markets

VOOL can connect to your **Kalshi** and **Polymarket** accounts to read your balance and the value
of your positions. The connection is read-only: VOOL never places, changes or cancels a bet or an
order, and never moves money.

Both live in **Settings → API Keys → Prediction markets**. Each has **Connect** and **Help to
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

Saved connections are listed under **Prediction markets** in **Your keys**:

* **Test** reads the balance (Kalshi) or the position value (Polymarket) again and shows it.
* **Remove** deletes the connection from this machine. Nothing is sent anywhere. To stop a Kalshi
  key working everywhere, also delete it on Kalshi.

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

## What to do next

* See all keys and connections — see [Provider keys](provider-keys.md).
* Set what VOOL may spend — see [Spending limits and price guards](spending-limits.md).
