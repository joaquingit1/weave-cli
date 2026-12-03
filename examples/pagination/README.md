# Pagination walkthrough

This example includes a one-indexed pagination function and two checks that expose an off-by-one error. Use a temporary copy so the fixture remains available for the next run.

From the repository root:

```sh
demo="$(mktemp -d)"
cp examples/pagination/*.cjs "$demo/"
weave-cli --cwd "$demo"
```

Enter this task:

> Delegate one read of pagination.cjs to Code review and one read of pagination.test.cjs to Test review. Fix the off-by-one and verify with node --test.

Open either subagent from the sidebar to inspect its selected model and evidence. With the default permissions, review the `node --test` approval. A successful run changes the offset to `(page - 1) * pageSize` and passes both checks.
