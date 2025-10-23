import { Probot } from "probot";
import { GoogleGenAI } from "@google/genai";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

export default (app: Probot) => {
  app.on("issues.opened", async (context) => {
    const issue = context.payload.issue;
    
    // Create a chat session
    const chat = ai.chats.create({
      model: 'gemini-2.0-flash',
      config: {
        temperature: 0.5,
        maxOutputTokens: 1024,
      }
    });

    // Start an interactive conversation about the issue
    const message1 = await chat.sendMessage({
      message: `I have a new GitHub issue with the title: "${issue.title}". Can you help me categorize it? Is it a bug, feature request, question, or documentation?`
    });
    
    const message2 = await chat.sendMessage({
      message: `Now, based on the title "${issue.title}", what are 3 specific questions I should ask to better understand this issue?`
    });
    
    const message3 = await chat.sendMessage({
      message: `Finally, suggest a good first step to address this issue.`
    });

    // Compile the conversation into a response
    const conversationSummary = `## 🤖 AI Analysis of Your Issue

### Issue Category
${message1.text}

### Key Questions to Consider
${message2.text}

### Suggested First Step
${message3.text}

---
*This analysis was generated through an interactive AI conversation.*`;

    const issueComment = context.issue({
      body: conversationSummary,
    });
    await context.octokit.issues.createComment(issueComment);
  });

  // Listen for PR label changes to automatically generate unit tests
  app.on("pull_request.labeled", async (context) => {
    const label = context.payload.label;
    const pr = context.payload.pull_request;
    const { owner, repo } = context.repo();
    const prNumber = pr.number;

    // Check if the label is "🧪 Unit tests required"
    if (label.name !== "🧪 Unit tests required") {
      context.log.info(`PR #${prNumber} labeled with "${label.name}", not the unit test trigger - skipping`);
      return;
    }

    context.log.info(`PR #${prNumber} labeled with "🧪 Unit tests required" - starting auto test generation`);

    try {
      // Step 1: Update labels - remove "required" and add "generating"
      context.log.info("Updating labels: removing '🧪 Unit tests required', adding '🤖 Generating unit tests'");
      
      await context.octokit.issues.removeLabel({
        owner,
        repo,
        issue_number: prNumber,
        name: "🧪 Unit tests required",
      });

      await context.octokit.issues.addLabels({
        owner,
        repo,
        issue_number: prNumber,
        labels: ["🤖 Generating unit tests"],
      });

      // Post initial status comment
      context.log.info("Posting status comment");
      await context.octokit.issues.createComment({
        owner,
        repo,
        issue_number: prNumber,
        body: `🤖 **Generating unit tests automatically...**\n\nI'm analyzing your code and generating comprehensive unit tests. This may take a moment.`,
      });

      // Step 2: Get the PR files
      context.log.info(`Fetching files for PR #${prNumber}`);
      const { data: files } = await context.octokit.pulls.listFiles({
        owner,
        repo,
        pull_number: prNumber,
      });
      context.log.info(`Found ${files.length} changed files`);

      // Step 3: Read the content of changed files and check for existing test files
      let codeContext = "";
      const fileTestPairs: Array<{
        sourceFile: string;
        sourceContent: string;
        testFile: string;
        existingTestContent?: string;
        testFileExists: boolean;
      }> = [];

      for (const file of files) {
        if (file.status !== "removed" && 
            (file.filename.endsWith(".ts") || file.filename.endsWith(".js") || file.filename.endsWith(".java"))) {
          try {
            context.log.info(`Reading content of ${file.filename}`);
            const { data: fileData } = await context.octokit.repos.getContent({
              owner,
              repo,
              path: file.filename,
              ref: pr.head.sha,
            });
            
            if ("content" in fileData) {
              const content = Buffer.from(fileData.content, "base64").toString("utf-8");
              codeContext += `\n\n--- File: ${file.filename} ---\n${content}`;

              // Determine test file path based on language
              let testFilePath = "";
              if (file.filename.endsWith(".java")) {
                // Java: src/main/java/.../*.java -> src/test/java/.../*Test.java
                testFilePath = file.filename
                  .replace("src/main/java", "src/test/java")
                  .replace(/\.java$/, "Test.java");
              } else if (file.filename.endsWith(".ts") || file.filename.endsWith(".js")) {
                // TypeScript/JavaScript: src/*.ts -> test/*.test.ts
                const ext = file.filename.endsWith(".ts") ? ".ts" : ".js";
                testFilePath = `test/${file.filename.replace(/^src\//, "").replace(new RegExp(`\\${ext}$`), `.test${ext}`)}`;
              }

              // Check if test file exists
              let existingTestContent: string | undefined;
              let testFileExists = false;

              try {
                context.log.info(`Checking if test file exists: ${testFilePath}`);
                const { data: testFileData } = await context.octokit.repos.getContent({
                  owner,
                  repo,
                  path: testFilePath,
                  ref: pr.head.sha,
                });

                if ("content" in testFileData) {
                  existingTestContent = Buffer.from(testFileData.content, "base64").toString("utf-8");
                  testFileExists = true;
                  context.log.info(`Test file exists: ${testFilePath}`);
                } else {
                  context.log.info(`Test file does not exist: ${testFilePath}`);
                }
              } catch (error) {
                context.log.info(`Test file does not exist (will create new): ${testFilePath}`);
                testFileExists = false;
              }

              fileTestPairs.push({
                sourceFile: file.filename,
                sourceContent: content,
                testFile: testFilePath,
                existingTestContent,
                testFileExists,
              });
            }
          } catch (error) {
            context.log.error(`Failed to read file ${file.filename}: ${error}`);
          }
        }
      }

      if (fileTestPairs.length === 0) {
        throw new Error("No code files found in PR to generate tests for");
      }

      // Step 4: Initialize Gemini AI and generate unit tests for each file
      context.log.info("Initializing Gemini AI for test generation");
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        throw new Error("GEMINI_API_KEY environment variable is not set");
      }

      const genAI = new GoogleGenAI({apiKey});

      // Detect project type based on file extensions
      const isJavaProject = fileTestPairs.some(pair => pair.sourceFile.endsWith(".java"));
      const testFramework = isJavaProject ? "JUnit 5" : "Vitest";
      
      context.log.info(`Detected project type: ${isJavaProject ? "Java SpringBoot" : "TypeScript/JavaScript"}`);

      // Generate tests for each file
      const generatedTestFiles: Array<{
        testFile: string;
        testContent: string;
        isUpdate: boolean;
      }> = [];

      for (const pair of fileTestPairs) {
        context.log.info(`Generating tests for ${pair.sourceFile} -> ${pair.testFile}`);
        
        let prompt = "";
        if (isJavaProject) {
          if (pair.testFileExists && pair.existingTestContent) {
            // Update existing Java test file
            prompt = `You are an expert Java testing engineer. Analyze the existing test file and the updated source code, then generate improved/updated unit tests.

Source Code (${pair.sourceFile}):
\`\`\`java
${pair.sourceContent}
\`\`\`

Existing Test File (${pair.testFile}):
\`\`\`java
${pair.existingTestContent}
\`\`\`

Requirements:
1. Generate comprehensive unit tests using JUnit 5 and Mockito
2. Keep existing tests that are still relevant
3. Add new tests for any new functionality in the source code
4. Update tests that need changes due to source code modifications
5. Use @SpringBootTest, @Mock, @InjectMocks as appropriate
6. Cover edge cases, error handling, and validation
7. Return ONLY the complete test code, no explanations or markdown formatting
8. Maintain the same package structure and imports

Generate the complete updated test file:`;
          } else {
            // Create new Java test file
            prompt = `You are an expert Java testing engineer. Generate comprehensive unit tests for the following Spring Boot code.

Source Code (${pair.sourceFile}):
\`\`\`java
${pair.sourceContent}
\`\`\`

Requirements:
1. Generate comprehensive unit tests using JUnit 5 and Mockito
2. Use @SpringBootTest, @Mock, @InjectMocks, @WebMvcTest as appropriate
3. Cover all public methods
4. Test edge cases, error handling, and validation
5. Include meaningful test method names following shouldXxx_whenYyy_thenZzz pattern
6. Add comments explaining complex test scenarios
7. Return ONLY the complete test code, no explanations or markdown formatting
8. Match the package structure of the source file (replace src/main/java with src/test/java)

Generate the complete test file:`;
          }
        } else {
          if (pair.testFileExists && pair.existingTestContent) {
            // Update existing TypeScript/JavaScript test file
            prompt = `You are an expert software testing engineer. Analyze the existing test file and the updated source code, then generate improved/updated unit tests.

Source Code (${pair.sourceFile}):
${pair.sourceContent}

Existing Test File (${pair.testFile}):
${pair.existingTestContent}

Requirements:
1. Generate comprehensive unit tests using Vitest
2. Keep existing tests that are still relevant
3. Add new tests for any new functionality in the source code
4. Update tests that need changes due to source code modifications
5. Use Vitest syntax (describe, it, expect)
6. Cover edge cases and error handling
7. Return ONLY the complete test code, no explanations or markdown formatting

Generate the complete updated test file:`;
          } else {
            // Create new TypeScript/JavaScript test file
            prompt = `You are an expert software testing engineer. Generate comprehensive unit tests for the following code using Vitest framework.

Source Code (${pair.sourceFile}):
${pair.sourceContent}

Requirements:
1. Generate comprehensive unit tests using Vitest
2. Use Vitest syntax: import { describe, it, expect } from 'vitest'
3. Cover all exported functions/classes
4. Test edge cases and error handling
5. Include meaningful test descriptions
6. Add comments explaining complex test scenarios
7. Return ONLY the complete test code, no explanations or markdown formatting
8. Make sure imports are correct and match the file paths

Generate the complete test file:`;
          }
        }

        const response = await genAI.models.generateContent({
          model: "gemini-2.5-flash",
          contents: prompt,
        });
        const generatedTests = response.text ?? '';
        
        // Clean up generated tests (remove markdown if present)
        let testContent = generatedTests
          .replace(/```java\n?/g, "")
          .replace(/```typescript\n?/g, "")
          .replace(/```ts\n?/g, "")
          .replace(/```javascript\n?/g, "")
          .replace(/```js\n?/g, "")
          .replace(/```\n?/g, "")
          .trim();

        generatedTestFiles.push({
          testFile: pair.testFile,
          testContent,
          isUpdate: pair.testFileExists,
        });

        context.log.info(`Generated ${pair.testFileExists ? 'updated' : 'new'} tests for ${pair.testFile}`);
      }

      context.log.info(`Successfully generated ${generatedTestFiles.length} test file(s)`);

      // Step 5: Get the current tree SHA for the PR branch
      context.log.info(`Getting current commit tree for branch ${pr.head.ref}`);
      const { data: refData } = await context.octokit.git.getRef({
        owner,
        repo,
        ref: `heads/${pr.head.ref}`,
      });
      const currentCommitSha = refData.object.sha;

      // Get the commit to access its tree
      const { data: commitData } = await context.octokit.git.getCommit({
        owner,
        repo,
        commit_sha: currentCommitSha,
      });
      const baseTreeSha = commitData.tree.sha;

      // Step 6: Create blobs for all test files
      context.log.info(`Creating blobs for ${generatedTestFiles.length} test file(s)`);
      const treeItems = [];
      
      for (const testFile of generatedTestFiles) {
        context.log.info(`Creating blob for ${testFile.testFile}`);
        const { data: blobData } = await context.octokit.git.createBlob({
          owner,
          repo,
          content: Buffer.from(testFile.testContent).toString('base64'),
          encoding: 'base64',
        });

        treeItems.push({
          path: testFile.testFile,
          mode: '100644' as const,
          type: 'blob' as const,
          sha: blobData.sha,
        });
      }

      // Step 7: Create a new tree with all test files
      context.log.info("Creating new tree with test files");
      const { data: newTree } = await context.octokit.git.createTree({
        owner,
        repo,
        base_tree: baseTreeSha,
        tree: treeItems,
      });

      // Step 8: Create a new commit
      const newFilesCount = generatedTestFiles.filter(f => !f.isUpdate).length;
      const updatedFilesCount = generatedTestFiles.filter(f => f.isUpdate).length;
      
      let commitMessage = `🤖 ${isJavaProject ? 'Java' : 'JavaScript/TypeScript'} unit tests for PR #${prNumber}`;
      if (newFilesCount > 0 && updatedFilesCount > 0) {
        commitMessage += ` (${newFilesCount} new, ${updatedFilesCount} updated)`;
      } else if (newFilesCount > 0) {
        commitMessage += ` (${newFilesCount} new)`;
      } else if (updatedFilesCount > 0) {
        commitMessage += ` (${updatedFilesCount} updated)`;
      }

      context.log.info(`Creating commit: ${commitMessage}`);
      const { data: newCommit } = await context.octokit.git.createCommit({
        owner,
        repo,
        message: commitMessage,
        tree: newTree.sha,
        parents: [currentCommitSha],
      });

      // Step 9: Update the reference to point to the new commit
      context.log.info(`Pushing commit to branch ${pr.head.ref}`);
      await context.octokit.git.updateRef({
        owner,
        repo,
        ref: `heads/${pr.head.ref}`,
        sha: newCommit.sha,
      });

      context.log.info("Commit pushed successfully");

      // Step 10: Update labels - remove "generating" and add "generated"
      context.log.info("Updating labels: removing '🤖 Generating unit tests', adding '✅ Unit tests generated'");
      
      await context.octokit.issues.removeLabel({
        owner,
        repo,
        issue_number: prNumber,
        name: "🤖 Generating unit tests",
      });

      await context.octokit.issues.addLabels({
        owner,
        repo,
        issue_number: prNumber,
        labels: ["✅ Unit tests generated"],
      });

      // Post success comment
      context.log.info("Posting success comment");
      
      const testFilesList = generatedTestFiles.map(f => 
        `- \`${f.testFile}\` ${f.isUpdate ? '*(updated)*' : '*(new)*'}`
      ).join('\n');

      const testCommand = isJavaProject ? '`mvn test` or `./gradlew test`' : '`npm test`';

      await context.octokit.issues.createComment({
        owner,
        repo,
        issue_number: prNumber,
        body: `✅ **Unit tests generated successfully!** 🎉

I've analyzed your code and generated comprehensive ${isJavaProject ? 'JUnit 5' : 'Vitest'} unit tests using Gemini AI.

**Test Framework:** ${testFramework}  
**Commit:** ${newCommit.sha.substring(0, 7)}  
**Files:** ${generatedTestFiles.length} test file(s)

${testFilesList}

The tests have been committed directly to this PR branch (\`${pr.head.ref}\`).

**Next steps:**
1. Pull the latest changes: \`git pull origin ${pr.head.ref}\`
2. Review the generated/updated test files
3. Run the tests locally: ${testCommand}
4. Adjust as needed for your specific use case

${updatedFilesCount > 0 ? `\n**Note:** ${updatedFilesCount} existing test file(s) were updated with new tests while preserving relevant existing tests.\n` : ''}
The tests should automatically run in your CI pipeline.`,
      });

      context.log.info(`Successfully completed auto test generation for PR #${prNumber}`);

    } catch (error) {
      context.log.error(`Error generating tests for PR #${prNumber}: ${error}`);
      
      // Remove "generating" label if it exists and add error label
      try {
        context.log.info("Updating labels to error state");
        
        // Try to remove generating label (might not exist if error happened early)
        try {
          await context.octokit.issues.removeLabel({
            owner,
            repo,
            issue_number: prNumber,
            name: "🤖 Generating unit tests",
          });
        } catch (e) {
          // Label might not exist, that's ok
          context.log.info("Could not remove 'Generating' label (might not exist)");
        }

        await context.octokit.issues.addLabels({
          owner,
          repo,
          issue_number: prNumber,
          labels: ["❌ Error generating unit tests"],
        });

        // Post error comment
        await context.octokit.issues.createComment({
          owner,
          repo,
          issue_number: prNumber,
          body: `❌ **Failed to generate unit tests**

An error occurred while generating unit tests: ${error}

Please check:
- GEMINI_API_KEY environment variable is set
- The PR contains valid code files (.ts or .js)
- API rate limits haven't been exceeded

You can try again by removing the "❌ Error generating unit tests" label and adding the "🧪 Unit tests required" label.`,
        });
      } catch (labelError) {
        context.log.error(`Failed to update error labels: ${labelError}`);
      }
    }
  });

  app.on("pull_request.opened", async (context) => {
    const pr = context.payload.pull_request;
    const labels = pr.labels.map((label) => label.name);
    
    // Check if the PR has the "🧪 unit test required" label
    if (labels.includes("🧪 unit test required")) {
      const { owner, repo } = context.repo();
      const baseBranch = pr.base.ref;
      const prNumber = pr.number;
      const newBranchName = `unit-tests-pr-${prNumber}`;

      try {
        // Post initial status comment
        const statusComment = context.issue({
          body: `🤖 Analyzing PR and generating unit tests with Gemini AI...\n\nThis may take a moment.`,
        });
        await context.octokit.issues.createComment(statusComment);

        // 1. Get the PR files
        const { data: files } = await context.octokit.pulls.listFiles({
          owner,
          repo,
          pull_number: prNumber,
        });

        // 2. Read the content of changed files
        let codeContext = "";
        for (const file of files) {
          if (file.status !== "removed" && (file.filename.endsWith(".ts") || file.filename.endsWith(".js"))) {
            try {
              const { data: fileData } = await context.octokit.repos.getContent({
                owner,
                repo,
                path: file.filename,
                ref: pr.head.sha,
              });
              
              if ("content" in fileData) {
                const content = Buffer.from(fileData.content, "base64").toString("utf-8");
                codeContext += `\n\n--- File: ${file.filename} ---\n${content}`;
              }
            } catch (error) {
              context.log.error(`Failed to read file ${file.filename}: ${error}`);
            }
          }
        }

        if (!codeContext) {
          throw new Error("No code files found in PR");
        }

        // 3. Initialize Gemini AI
        const apiKey = process.env.GEMINI_API_KEY;
        if (!apiKey) {
          throw new Error("GEMINI_API_KEY environment variable is not set");
        }

        const genAI = new GoogleGenAI({apiKey});

        // 4. Generate unit tests with Gemini
        const prompt = `You are an expert software testing engineer. Generate comprehensive unit tests for the following code using Vitest framework.

Project context:
- Testing framework: Vitest
- Test file pattern: test/**/*.test.ts
- Import style: import { describe, it, expect } from 'vitest'

Code to test:
${codeContext}

Requirements:
1. Generate comprehensive unit tests covering main functionality, edge cases, and error handling
2. Use Vitest syntax (describe, it, expect)
3. Include meaningful test descriptions
4. Add comments explaining complex test scenarios
5. Test both success and failure cases
6. Return ONLY the test code, no explanations or markdown formatting
7. Make sure imports are correct and match the file paths

Generate the complete test file:`;

        const response = await genAI.models.generateContent({
          model: "gemini-2.5-flash",
          contents: prompt,
        });
        const generatedTests = response.text ?? '';

        // 5. Get the SHA of the base branch
        const { data: refData } = await context.octokit.git.getRef({
          owner,
          repo,
          ref: `heads/${baseBranch}`,
        });
        const baseSha = refData.object.sha;

        // 6. Create a new branch
        await context.octokit.git.createRef({
          owner,
          repo,
          ref: `refs/heads/${newBranchName}`,
          sha: baseSha,
        });

        // 7. Clean up generated tests (remove markdown if present)
        let testContent = generatedTests
          .replace(/```typescript\n?/g, "")
          .replace(/```ts\n?/g, "")
          .replace(/```javascript\n?/g, "")
          .replace(/```js\n?/g, "")
          .replace(/```\n?/g, "")
          .trim();

        // 8. Create test file name based on main changed file
        const mainFile = files.find(f => f.filename.endsWith(".ts") || f.filename.endsWith(".js"));
        const testFileName = mainFile 
          ? `test/${mainFile.filename.replace(/^src\//, "").replace(/\.(ts|js)$/, ".test.ts")}`
          : `test/pr-${prNumber}.test.ts`;

        // 9. Commit the file to the new branch
        await context.octokit.repos.createOrUpdateFileContents({
          owner,
          repo,
          path: testFileName,
          message: `🤖 Add AI-generated unit tests for PR #${prNumber}`,
          content: Buffer.from(testContent).toString('base64'),
          branch: newBranchName,
        });

        // 10. Post success comment with the link to the new branch
        const comment = context.issue({
          body: `✅ AI-generated unit tests created successfully! 🎉

I've analyzed your code and generated comprehensive unit tests using Gemini AI.

**Branch:** \`${newBranchName}\`  
**Test file:** \`${testFileName}\`

You can:
- [View the branch](https://github.com/${owner}/${repo}/tree/${newBranchName})
- [View the test file](https://github.com/${owner}/${repo}/blob/${newBranchName}/${testFileName})
- Clone it locally: \`git fetch origin ${newBranchName} && git checkout ${newBranchName}\`
- Review and refine the tests, then push to this branch

**Next steps:**
1. Review the generated tests
2. Run them locally: \`npm test\`
3. Adjust as needed for your specific use case
4. Merge or cherry-pick into your PR branch`,
        });
        await context.octokit.issues.createComment(comment);
      } catch (error) {
        // Handle errors
        const errorComment = context.issue({
          body: `⚠️ Could not automatically generate unit tests: ${error}

Please check:
- GEMINI_API_KEY environment variable is set
- The PR contains valid code files
- API rate limits haven't been exceeded`,
        });
        await context.octokit.issues.createComment(errorComment);
        context.log.error(`Error generating tests: ${error}`);
      }
    }
  });

  // Listen for comments on pull requests where the bot is mentioned
  app.on("issue_comment.created", async (context) => {
    context.log.info("issue_comment.created event received");
    
    const comment = context.payload.comment;
    const issue = context.payload.issue;
    
    // Check if this is a PR comment (issues with pull_request key are PRs)
    if (!issue.pull_request) {
      context.log.info("Comment is on an issue, not a PR - skipping");
      return;
    }

    context.log.info(`Comment detected on PR #${issue.number}`);
    context.log.info(`Comment body: ${comment.body.substring(0, 100)}...`);

    // Check if the bot is mentioned in the comment
    // GitHub Apps can be mentioned in several ways:
    // - @app-name[bot]
    // - @owner/app-name
    // - Or just trigger on any comment starting with @ for testing
    const commentLower = comment.body.toLowerCase();
    const isBotMentioned = 
      commentLower.includes('[bot]') || 
      commentLower.includes('@') ||  // Any @ mention for now
      comment.body.includes(`@${context.payload.repository.owner.login}`);
    
    context.log.info(`Bot mention check: ${isBotMentioned} (has @: ${commentLower.includes('@')}, has [bot]: ${commentLower.includes('[bot]')})`);
    
    if (!isBotMentioned) {
      context.log.info("Bot not mentioned in comment - skipping");
      return;
    }

    const { owner, repo } = context.repo();
    const issueNumber = issue.number;
    
    context.log.info(`Bot mentioned in ${owner}/${repo} PR #${issueNumber}`);

    // Special handling for red-panda-demo/rice-api
    if (owner === "red-panda-demo" && repo === "rice-api") {
      context.log.info(`Starting cross-repo update process for rice-api PR #${issueNumber}`);
      
      try {
        context.log.info("Posting initial status comment");
        await context.octokit.issues.createComment({
          owner,
          repo,
          issue_number: issueNumber,
          body: `🚀 Detected mention in rice-api! Starting cross-repo update process for nasi-goring-api and nasi-lemak-api...`,
        });

        // Get the PR details
        context.log.info(`Fetching PR details for #${issueNumber}`);
        const { data: pr } = await context.octokit.pulls.get({
          owner,
          repo,
          pull_number: issueNumber,
        });
        context.log.info(`PR details fetched: ${pr.title}`);

        // Get the PR diff and files
        context.log.info("Fetching list of changed files");
        const { data: files } = await context.octokit.pulls.listFiles({
          owner,
          repo,
          pull_number: issueNumber,
        });
        context.log.info(`Found ${files.length} changed files`);

        // Note: Full diff can be retrieved if needed:
        // const { data: diffData } = await context.octokit.pulls.get({
        //   owner, repo, pull_number: issueNumber,
        //   mediaType: { format: 'diff' }
        // });

        // Build context about the rice-api PR
        context.log.info("Building PR context");
        let prContext = `# Rice API PR #${issueNumber}: ${pr.title}\n\n`;
        prContext += `**Branch:** ${pr.head.ref} -> ${pr.base.ref}\n`;
        prContext += `**SHA:** ${pr.head.sha}\n\n`;
        prContext += `## Changed Files:\n`;
        files.forEach(file => {
          prContext += `- ${file.filename} (+${file.additions} -${file.deletions})\n`;
        });

        // Target repositories
        const targetRepos = ["nasi-goreng-api", "nasi-lemak-api"];
        const timestamp = new Date().toISOString();
        const timestampShort = Date.now(); // Unix timestamp for branch name (shorter)
        const newBranchName = `sync-from-rice-api-pr-${issueNumber}-${timestampShort}`;
        
        context.log.info(`Target repositories: ${targetRepos.join(", ")}`);
        context.log.info(`New branch name: ${newBranchName}`);

        // Process each target repo
        for (const targetRepo of targetRepos) {
          try {
            context.log.info(`Processing ${targetRepo}...`);

            // Get the default branch
            context.log.info(`Fetching default branch for ${targetRepo}`);
            const { data: repoData } = await context.octokit.repos.get({
              owner,
              repo: targetRepo,
            });
            const defaultBranch = repoData.default_branch;
            context.log.info(`Default branch: ${defaultBranch}`);

            // Get the SHA of the default branch
            context.log.info(`Getting SHA for ${defaultBranch}`);
            const { data: refData } = await context.octokit.git.getRef({
              owner,
              repo: targetRepo,
              ref: `heads/${defaultBranch}`,
            });
            const baseSha = refData.object.sha;
            context.log.info(`Base SHA: ${baseSha.substring(0, 7)}`);

            // Create a new branch
            context.log.info(`Creating branch ${newBranchName} in ${targetRepo}`);
            await context.octokit.git.createRef({
              owner,
              repo: targetRepo,
              ref: `refs/heads/${newBranchName}`,
              sha: baseSha,
            });
            context.log.info(`Branch ${newBranchName} created successfully`);

            // Create a new file with PR context
            const fileName = `sync/rice-api-pr-${issueNumber}-${timestampShort}.md`;
            context.log.info(`Creating file: ${fileName}`);
            const fileContent = `# Sync from rice-api PR #${issueNumber}

**Generated:** ${timestamp}
**Source PR:** https://github.com/${owner}/rice-api/pull/${issueNumber}

${prContext}

## Summary
This file was automatically created in response to a bot mention in rice-api PR #${issueNumber}.

## Next Steps
Review the changes from the rice-api PR and determine if similar updates are needed in ${targetRepo}.
`;

            // Commit the file to the new branch
            context.log.info(`Committing ${fileName} to branch ${newBranchName}`);
            await context.octokit.repos.createOrUpdateFileContents({
              owner,
              repo: targetRepo,
              path: fileName,
              message: `🤖 Sync from rice-api PR #${issueNumber}`,
              content: Buffer.from(fileContent).toString('base64'),
              branch: newBranchName,
            });
            context.log.info(`File committed successfully`);

            // Create a pull request
            context.log.info(`Creating PR in ${targetRepo} from ${newBranchName} to ${defaultBranch}`);
            
            // Build file lists for commands
            const changedFiles = files.filter(f => f.status !== 'removed');
            const touchCommands = changedFiles.map(f => `touch ${f.filename}`).join('\n');
            
            const { data: newPr } = await context.octokit.pulls.create({
              owner,
              repo: targetRepo,
              title: `🤖 Sync from rice-api PR #${issueNumber} (${new Date(timestampShort).toLocaleString()})`,
              head: newBranchName,
              base: defaultBranch,
              body: `## Automated Sync from rice-api

This PR was automatically created in response to a bot mention in [rice-api PR #${issueNumber}](https://github.com/${owner}/rice-api/pull/${issueNumber}).

### Source PR Details
- **Title:** ${pr.title}
- **Branch:** \`${pr.head.ref}\` -> \`${pr.base.ref}\`
- **Author:** @${pr.user?.login}

---

## 🔧 Developer Instructions

### Option 1: Checkout this branch to continue working

\`\`\`bash
# Clone the repository (if not already cloned)
git clone https://github.com/${owner}/${targetRepo}.git
cd ${targetRepo}

# Fetch and checkout the sync branch
git fetch origin ${newBranchName}
git checkout ${newBranchName}

# Make your changes, then commit and push
git add .
git commit -m "your commit message"
git push origin ${newBranchName}
\`\`\`

### Option 2: Create files manually in your own branch

If you prefer to create the files manually in your own branch instead of checking out this one:

\`\`\`bash
# Create the necessary directories and files
${touchCommands}

# Then edit the files with the appropriate content
# Refer to the rice-api PR for the changes: https://github.com/${owner}/rice-api/pull/${issueNumber}/files
\`\`\`

---

📄 **Sync details:** See \`${fileName}\` in this PR for more information about the source changes.`,
            });

            context.log.info(`✓ Successfully created PR #${newPr.number} in ${targetRepo}`);

          } catch (error) {
            context.log.error(`Error processing ${targetRepo}: ${error}`);
            await context.octokit.issues.createComment({
              owner,
              repo,
              issue_number: issueNumber,
              body: `⚠️ Failed to create PR in ${targetRepo}: ${error}`,
            });
          }
        }

        // Post success summary
        context.log.info("All target repos processed, posting success summary");
        const successMessage = `✅ Cross-repo update complete!

I've created PRs in the following repositories:
${targetRepos.map(r => `- [${r}](https://github.com/${owner}/${r}/pulls)`).join('\n')}

**Branch name:** \`${newBranchName}\`
**Created at:** ${new Date(timestampShort).toLocaleString()}

Each PR contains:
- 📄 A sync file with details about this rice-api PR
- 🔗 Links back to this PR for reference
- 📝 Summary of changed files
- 🛠️ Developer instructions for checkout or manual creation

**Note:** Each sync creates a unique timestamped branch, so you can trigger multiple syncs without conflicts.

Please review and merge the PRs as needed.`;

        await context.octokit.issues.createComment({
          owner,
          repo,
          issue_number: issueNumber,
          body: successMessage,
        });
        
        context.log.info(`Cross-repo update complete for rice-api PR #${issueNumber}`);

      } catch (error) {
        context.log.error(`Error in cross-repo update: ${error}`);
        await context.octokit.issues.createComment({
          owner,
          repo,
          issue_number: issueNumber,
          body: `❌ Failed to complete cross-repo update: ${error}`,
        });
      }
      
      return; // Exit early for rice-api special handling
    }

  
  });
};
