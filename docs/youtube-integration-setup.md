# Setting Up YouTube Integration

This document provides instructions on how to configure the YouTube Data API v3 for the bot to enable channel tracking and new video notifications.

## Prerequisites
- A Google Account.
- Access to the [Google Cloud Console](https://console.cloud.google.com/).

## Step-by-Step Configuration

### 1. Create a Google Cloud Project
1. Log in to the [Google Cloud Console](https://console.cloud.google.com/).
2. Click on the project dropdown in the top header and select **"New Project"**.
3. Give your project a name (e.g., `Washodo-Bot-YouTube`) and click **Create**.

### 2. Enable the YouTube Data API v3
1. Ensure your new project is selected in the top dropdown.
2. Navigate to **APIs & Services** $\rightarrow$ **Library**.
3. Search for **"YouTube Data API v3"**.
4. Click on the result and then click the **Enable** button.

### 3. Generate an API Key
1. Navigate to **APIs & Services** $\rightarrow$ **Credentials**.
2. Click **+ Create Credentials** at the top of the page.
3. Select **API key**.
4. A dialog will appear showing your new API key. **Copy this key** for use in the bot configuration.

### 4. (Optional) Restrict Your API Key
To prevent unauthorized use of your quota:
1. In the **Credentials** tab, click the edit icon (pencil) next to your API key.
2. Under **API restrictions**, select **Restrict key**.
3. Select **YouTube Data API v3** from the dropdown list.
4. Click **Save**.

## Bot Configuration

Add the following variable to your `.env` file:

```env
YOUTUBE_API_KEY=your_api_key_here
```

After updating the `.env` file, restart the application to apply the changes.

---

## Troubleshooting & Notes
- **Quota Limits**: The YouTube Data API has a daily quota. Polling too frequently or tracking too many channels may deplete this quota.
- **Channel IDs**: When adding channels in the Admin Panel, ensure you are using the **Channel ID** (usually starts with `UC...`) rather than the custom handle or username for the most reliable results.
