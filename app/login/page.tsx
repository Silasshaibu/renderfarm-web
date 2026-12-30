import LoginForm from './LoginForm'

export const metadata = { title: 'Sign in · Renderfarm' }

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  const params = await searchParams
  const port   = typeof params.port === 'string' ? params.port : null

  return <LoginForm port={port} />
}
