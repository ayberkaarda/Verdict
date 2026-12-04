Rails.application.routes.draw do
  root "home#index"
  get "rails/:id", to: "orders#show"
end
