import apiCore from "./_shared/api-core.cjs";
import { getUser } from "@netlify/identity";

export default async (request, context) => {
  const identityUser = await getUser();
  return apiCore.handler(request, context, { identityUser });
};

export const config = {
  path: "/api/*"
};
