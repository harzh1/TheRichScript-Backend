# RichScript Connect desktop bridge

This is the private stdio bridge for hosts with local MCP support. Install the locked dependencies with `npm ci --ignore-scripts` using Node 22 or 24. Configure the host with the absolute path to desktop.js, the exact HTTPS origin, registered client ID, registered loopback callback port and requested permissions.

```json
{
  "mcpServers": {
    "richscript": {
      "command": "node",
      "args": ["C:/RichScript/desktop.js", "https://api.example.com", "desktop-pilot", "48673", "accounts:read"]
    }
  }
}
```

Replace the example origin and client with the values from your administrator. Register the exact callback `http://127.0.0.1:48673/callback`. Open the link returned by `connect_richscript` on this computer within 15 minutes. Only enter your password on the trusted RichScript site. Use a fresh link after cancellation.

Tokens stay in memory by default. On Windows you can set the host's server environment variable `RICHSCRIPT_REMEMBER_PROFILE` to a unique profile name. Use separate profiles for different accounts. The same Windows user can decrypt that profile. To remove access, disconnect in RichScript settings. Restarting without the variable disables reuse of the saved session.

For writes, add only the relevant permission and sign in again. Verify the amount, currency, account, dates and recurrence. Use one UUID per intent, reuse it on retry and check the request status. A pending proposal still needs owner approval. No payment is sent to a bank.
