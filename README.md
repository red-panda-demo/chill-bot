# probot-basic

> A GitHub App built with [Probot](https://github.com/probot/probot) that automatically generates unit tests using AI

## Features

- 🤖 **AI-Powered Test Generation**: Automatically generates comprehensive unit tests using Google's Gemini AI
- 🏷️ **Label-Based Triggering**: Activates when a PR is created with the "🧪 unit test required" label
- 🌿 **Automatic Branch Creation**: Creates a new branch with generated tests
- ✅ **Vitest Integration**: Generates tests compatible with your existing Vitest setup

## Setup

```sh
# Install dependencies
npm install

# Configure environment variables (see below)

# Run the bot
npm start
```

### Environment Variables

Create a `.env` file in the root directory with the following variables:

```bash
# GitHub App Configuration
APP_ID=your-github-app-id
PRIVATE_KEY_PATH=path-to-private-key.pem
WEBHOOK_SECRET=your-webhook-secret

# Gemini AI Configuration
GEMINI_API_KEY=your-gemini-api-key
```

**Getting a Gemini API Key:**
1. Visit [Google AI Studio](https://makersuite.google.com/app/apikey)
2. Sign in with your Google account
3. Create a new API key
4. Copy the key and add it to your `.env` file
5. The free tier includes generous rate limits for testing

## Usage

Once deployed:

1. Add the GitHub App to your repository
2. Create a Pull Request
3. Add the label "🧪 unit test required" to the PR
4. The bot will:
   - Analyze all code files in the PR
   - Generate comprehensive unit tests using Gemini AI
   - Create a new branch `unit-tests-pr-{number}` with the tests
   - Post a comment with links and instructions

## Docker

```sh
# 1. Build container
docker build -t probot-basic .

# 2. Start container
docker run -e APP_ID=<app-id> -e PRIVATE_KEY=<pem-value> -e GEMINI_API_KEY=<your-key> probot-basic
```

## Contributing

If you have suggestions for how probot-basic could be improved, or want to report a bug, open an issue! We'd love all and any contributions.

For more, check out the [Contributing Guide](CONTRIBUTING.md).

## License

[ISC](LICENSE) © 2025 TINGWEIJING
