local kong = kong
local jwt_parser = require "kong.plugins.jwt.jwt_parser"

local AuthPerimeterHandler = {
  PRIORITY = 900,
  VERSION = "1.3.0",
}

local function invalid_claims()
  return kong.response.exit(401, { message = "Invalid identity claims" })
end

local function safe_value(value)
  return type(value) == "string" and value ~= "" and not value:find("[%c,]")
end

local function valid_list(values)
  if type(values) ~= "table" then return false end
  local count = 0
  for key, value in pairs(values) do
    if type(key) ~= "number" or key < 1 or key % 1 ~= 0 or not safe_value(value) then
      return false
    end
    count = count + 1
  end
  return count == #values
end

-- RFC 7519: "aud" puede ser una cadena o un arreglo de cadenas.
local function audience_matches(aud, expected)
  if type(aud) == "string" then
    return aud == expected
  end
  if type(aud) == "table" then
    for _, value in ipairs(aud) do
      if value == expected then return true end
    end
  end
  return false
end

-- Cabeceras de identidad que solo puede poner el Gateway. Cualquier otra
-- cabecera X-User-* que llegue del cliente también se elimina (DEF-M-01).
local IDENTITY_HEADERS = {
  "X-User-Id", "X-Staff-Id", "X-User-Roles", "X-User-Permissions",
  "X-User-Type", "X-User-Role", "X-User-Role-Label", "X-User-Email",
  "X-Password-Temporary",
}

local function clear_identity_headers()
  for _, name in ipairs(IDENTITY_HEADERS) do
    kong.service.request.clear_header(name)
  end
  local incoming = kong.request.get_headers()
  if type(incoming) == "table" then
    for name in pairs(incoming) do
      if type(name) == "string" and name:lower():find("^x%-user%-") then
        kong.service.request.clear_header(name)
      end
    end
  end
end

-- El administrador es el único usuario con el rol ADMINISTRADOR (REQ-AUTH-008).
local function user_type(roles)
  if type(roles) == "table" then
    for _, role in ipairs(roles) do
      if role == "ADMINISTRADOR" then return "ADMIN" end
    end
  end
  return "STAFF"
end

function AuthPerimeterHandler:access(conf)
  clear_identity_headers()

  -- The global instance only sanitizes public requests. Protected routes override it.
  if not conf.require_jwt then
    return
  end

  local token = kong.ctx.shared.authenticated_jwt_token
  if type(token) ~= "string" or not kong.client.get_credential() then
    return kong.response.exit(401, { message = "Unauthorized" })
  end
  -- Kong 3.4 shares an encoded token after verification, not a claims table.
  local jwt = jwt_parser:new(token)
  if not jwt or type(jwt.claims) ~= "table" then return invalid_claims() end
  local jwt_claims = jwt.claims
  if jwt_claims.iss ~= conf.issuer or not safe_value(jwt_claims.sub) then
    return invalid_claims()
  end
  -- El plugin jwt de Kong solo verifica exp/nbf; la audiencia se valida aquí.
  if not audience_matches(jwt_claims.aud, conf.audience) then
    return invalid_claims()
  end
  if jwt_claims.mustChangePassword ~= nil and type(jwt_claims.mustChangePassword) ~= "boolean" then
    return invalid_claims()
  end
  local staff_id = jwt_claims.staffId
  local numeric_staff_id = type(staff_id) == "number" and staff_id == math.floor(staff_id)
                          and staff_id > -math.huge and staff_id < math.huge
  if staff_id ~= nil and not safe_value(staff_id) and not numeric_staff_id then
    return invalid_claims()
  end
  for _, name in ipairs({ "roles", "permissions" }) do
    if jwt_claims[name] ~= nil and not valid_list(jwt_claims[name]) then
      return invalid_claims()
    end
  end

  local path = kong.request.get_path():gsub("/$", "")
  local method = kong.request.get_method()

  if jwt_claims.mustChangePassword == true then
    local is_allowed = (path == "/api/v1/auth/change-initial-password" and method == "POST")
                    or (path == "/api/v1/auth/logout" and method == "POST")
                    or (path == "/api/v1/auth/me" and method == "GET")

    if not is_allowed then
      return kong.response.exit(403, {
        code = "PASSWORD_CHANGE_REQUIRED",
        message = "Debe cambiar su contraseña temporal antes de acceder a servicios operativos."
      }, { ["Content-Type"] = "application/json" })
    end
  end

  if jwt_claims.sub then
    kong.service.request.set_header("X-User-Id", tostring(jwt_claims.sub))
  end

  if jwt_claims.staffId then
    kong.service.request.set_header("X-Staff-Id", tostring(jwt_claims.staffId))
  end

  kong.service.request.set_header("X-User-Type", user_type(jwt_claims.roles))

  if jwt_claims.roles and type(jwt_claims.roles) == "table" then
    kong.service.request.set_header("X-User-Roles", table.concat(jwt_claims.roles, ","))
  end

  if jwt_claims.permissions and type(jwt_claims.permissions) == "table" then
    kong.service.request.set_header("X-User-Permissions", table.concat(jwt_claims.permissions, ","))
  end

  local raw_path = kong.request.get_path()
  if raw_path:find("^/api/v1/menu/media") then
    kong.service.request.set_path((raw_path:gsub("^/api/v1/menu/media", "/api/v1/media")))
  end
end

return AuthPerimeterHandler
