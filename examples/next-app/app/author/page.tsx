// Demo sign-in for authors: posts the token (EXAMPLE_AUTHOR_TOKEN) to /author/sign-in, which sets the cookie the
// preview checks. A real app uses its own sign-in; only `isAuthor(request)` matters to @foliwake/next.
export default function AuthorSignIn() {
  return (
    <form method="post" action="/author/sign-in">
      <label>Author token <input name="token" type="password" autoComplete="off" /></label> <button type="submit">Sign in</button>
    </form>
  );
}
